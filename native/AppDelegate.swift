import Cocoa
import SafariServices
import Darwin

private final class AppWakeResult: @unchecked Sendable {
    private let lock = NSLock()
    private var code: Int32?
    func complete(_ value: Int32) { lock.lock(); code = value; lock.unlock() }
    func value() -> Int32? { lock.lock(); defer { lock.unlock() }; return code }
}

private struct UploadFileMeta {
    let name: String
    let path: String
    let size: Int64
    let mimeType: String
}

private struct UploadApprovalRequest {
    let origin: String
    let files: [UploadFileMeta]
}

private func isUnsafeDisplayScalar(_ scalar: Unicode.Scalar) -> Bool {
    let v = scalar.value
    if v < 0x20 || v == 0x7F { return true }
    if v == 0x061C || (0x200E...0x200F).contains(v) || (0x202A...0x202E).contains(v) || (0x2066...0x2069).contains(v) {
        return true
    }
    switch scalar.properties.generalCategory {
    case .control, .lineSeparator, .paragraphSeparator:
        return true
    default:
        return false
    }
}

private func sanitizeDisplay(_ value: String) -> String {
    var out = ""
    out.reserveCapacity(value.count)
    for scalar in value.unicodeScalars {
        if isUnsafeDisplayScalar(scalar) {
            out += String(format: "\\u{%04X}", scalar.value)
        } else {
            out.unicodeScalars.append(scalar)
        }
    }
    return out
}

private func validOrigin(_ value: String) -> Bool {
    guard value.count <= 256,
          !value.unicodeScalars.contains(where: isUnsafeDisplayScalar),
          let parts = URLComponents(string: value),
          let scheme = parts.scheme, (scheme == "http" || scheme == "https"),
          let host = parts.host, !host.isEmpty,
          parts.user == nil, parts.password == nil,
          parts.path.isEmpty, parts.query == nil, parts.fragment == nil else {
        return false
    }
    return true
}

private func parseUploadRequest() -> UploadApprovalRequest? {
    var data = Data()
    while data.count < 65537 {
        let chunk = (try? FileHandle.standardInput.read(upToCount: 65537 - data.count)) ?? Data()
        if chunk.isEmpty { break }
        data.append(chunk)
    }
    guard !data.isEmpty, data.count <= 65536,
          let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let version = json["version"] as? NSNumber,
          CFGetTypeID(version) != CFBooleanGetTypeID(),
          version.intValue == 1,
          let origin = json["origin"] as? String,
          validOrigin(origin),
          let rawFiles = json["files"] as? [[String: Any]],
          !rawFiles.isEmpty, rawFiles.count <= 10 else {
        return nil
    }
    var files: [UploadFileMeta] = []
    for item in rawFiles {
        guard let name = item["name"] as? String, !name.isEmpty,
              let path = item["path"] as? String, path.hasPrefix("/"),
              let sizeNum = item["size"] as? NSNumber,
              CFGetTypeID(sizeNum) != CFBooleanGetTypeID(),
              sizeNum.int64Value > 0,
              let mimeType = item["mimeType"] as? String, !mimeType.isEmpty else {
            return nil
        }
        files.append(UploadFileMeta(name: name, path: path, size: sizeNum.int64Value, mimeType: mimeType))
    }
    return UploadApprovalRequest(origin: origin, files: files)
}

private func formatByteSize(_ bytes: Int64) -> String {
    let formatter = ByteCountFormatter()
    formatter.allowedUnits = [.useBytes, .useKB, .useMB, .useGB]
    formatter.countStyle = .file
    return formatter.string(fromByteCount: bytes)
}

@MainActor
private func runConfirmUpload() -> Int32 {
    guard let request = parseUploadRequest() else {
        FileHandle.standardOutput.write(Data("{\"approved\":false}\n".utf8))
        return 2
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.activate(ignoringOtherApps: true)

    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.icon = app.applicationIconImage
    let safeOrigin = sanitizeDisplay(request.origin)
    let countText = request.files.count == 1 ? "1 local file" : "\(request.files.count) local files"
    alert.messageText = "Allow Safari Agent to upload \(countText) to \(safeOrigin)?"

    var lines: [String] = []
    lines.append("Origin: \(safeOrigin)")
    lines.append("")
    for file in request.files {
        lines.append("• \(sanitizeDisplay(file.name)) (\(formatByteSize(file.size)), \(sanitizeDisplay(file.mimeType)))")
        lines.append("  \(sanitizeDisplay(file.path))")
    }
    lines.append("")
    lines.append("Only allow this if you asked an agent to upload these files to this site.")
    alert.informativeText = lines.joined(separator: "\n")

    // Cancel is the first/default button so accidental Return or Escape never approves.
    let cancelButton = alert.addButton(withTitle: "Cancel")
    cancelButton.keyEquivalent = "\u{1b}"
    let allowButton = alert.addButton(withTitle: "Allow Upload")
    allowButton.keyEquivalent = ""

    alert.window.level = .floating
    let response = alert.runModal()
    let approved = (response == .alertSecondButtonReturn)
    let payload = approved ? "{\"approved\":true}\n" : "{\"approved\":false}\n"
    FileHandle.standardOutput.write(Data(payload.utf8))
    return 0
}

@main
enum AppEntry {
    @MainActor
    static func main() {
        if CommandLine.arguments.contains("--confirm-upload") {
            guard CommandLine.arguments.count == 2,
                  Bundle.main.bundleIdentifier == "app.stonehub.safari-agent" else { exit(4) }
            exit(runConfirmUpload())
        }
        if CommandLine.arguments.contains("--bridge-wake") {
            guard CommandLine.arguments.count == 2,
                  Bundle.main.bundleIdentifier == "app.stonehub.safari-agent" else { exit(4) }
            // This path runs as the actual CFBundleExecutable, before AppKit
            // application startup or storyboard/window creation.
            let result = AppWakeResult()
            SFSafariApplication.dispatchMessage(withName: "bridge-wake",
                toExtensionWithIdentifier: "app.stonehub.safari-agent.Extension",
                userInfo: ["kind": "wake", "version": 1]) { error in
                    if let error = error as NSError? {
                        let allowed = [SFErrorDomain, NSCocoaErrorDomain, NSPOSIXErrorDomain]
                        let domain = allowed.contains(error.domain) ? error.domain : "other"
                        FileHandle.standardError.write(Data("Safari Agent wake error domain=\(domain) code=\(error.code)\n".utf8))
                    }
                    result.complete(error == nil ? 0 : 1)
                }
            let deadline = ProcessInfo.processInfo.systemUptime + 3
            while result.value() == nil && ProcessInfo.processInfo.systemUptime < deadline {
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02))
            }
            exit(result.value() ?? 2)
        }
        exit(NSApplicationMain(CommandLine.argc, CommandLine.unsafeArgv))
    }
}

// Preserve the converter storyboard's delegate class and normal setup window.
class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {}
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
