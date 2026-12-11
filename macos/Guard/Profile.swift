import Foundation

/// The kernel's part of the guard: a macOS sandbox profile for everything a session starts, whatever program or script
/// does it, and for as long as it runs. Nearly everything is allowed; what's listed here isn't.
///
/// `sudo`, `crontab` and other programs that become root are refused by the kernel inside any sandbox, and launchd takes
/// no jobs from one.
struct Profile {
  let home: String

  var text: String {
    var lines = ["(version 1)", "(allow default)"]
    // Folders that can't be deleted, moved or have their permissions changed. Work inside them carries on.
    lines.append("(deny file-write*\n" + folders.map { "  (literal \(Self.quote($0)))" }.joined(separator: "\n") + ")")
    lines.append(
      """
      (deny file-write*
        (subpath \(quoted("Library/LaunchAgents")))
        (subpath \(quoted("Library/Application Support/Agent Utilities")))
        (subpath "/Applications/Agent Utilities.app")
        (regex #"^\(Self.escape(home))/Library/Preferences/bartoszbak\\.org\\.agent-utilities")
        (require-all (subpath \(quoted(".ssh"))) (require-not (regex #"^\(Self.escape(home))/\\.ssh/known_hosts")))
        (regex #"^/dev/r?disk"))
      (deny file-write-unlink (subpath \(quoted("Library/Keychains"))))
      (deny process-exec*
        (literal "/sbin/pfctl") (literal "/usr/libexec/ApplicationFirewall/socketfilterfw") (literal "/usr/bin/tccutil")
        (literal "/usr/bin/tmutil") (literal "/usr/bin/sfltool") (literal "/usr/sbin/asr") (literal "/usr/bin/crontab"))
      ; Changing network, security or login settings asks for one of these first.
      (deny authorization-right-obtain)
      ; Erasing and partitioning go through this; listing, mounting and ejecting don't.
      (deny mach-lookup (global-name "com.apple.storagekitd.dm"))
      ; A terminal would run things outside the session.
      (deny appleevent-send (appleevent-destination "com.apple.Terminal") (appleevent-destination "com.googlecode.iterm2"))
      ; These need to leave the sandbox to start at all, and only look.
      (allow process-exec* (literal "/bin/ps") (literal "/usr/bin/top") (with no-sandbox))
      """)
    return lines.joined(separator: "\n")
  }

  /// The home folder, everything directly in it that holds the user's things, `~/Library`'s folders, and disks.
  private var folders: [String] {
    let files = FileManager.default
    func children(_ folder: String) -> [String] {
      ((try? files.contentsOfDirectory(atPath: folder)) ?? []).map { folder + "/" + $0 }.filter {
        var directory: ObjCBool = false
        return files.fileExists(atPath: $0, isDirectory: &directory) && directory.boolValue
      }
    }
    let rules = Rules(home: home)
    let found = children(home) + children(home + "/Library") + children(home + "/Library/Mobile Documents") + children(home + "/Library/CloudStorage")
    // Not /opt/homebrew: Homebrew won't work without write access to it (the command rules still protect it).
    return ([home, "/Applications"] + children("/Volumes") + found.filter { rules.protected($0) != nil }).sorted()
  }

  private func quoted(_ path: String) -> String { Self.quote(home + "/" + path) }

  private static func quote(_ path: String) -> String {
    "\"" + path.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
  }

  private static func escape(_ path: String) -> String {
    NSRegularExpression.escapedPattern(for: path).replacingOccurrences(of: "\\/", with: "/")
  }
}
