import Foundation

/// Which commands an SSH session may not run. Used on the command text as it arrives, and by the stand-ins for `rm`,
/// `mv`, `diskutil` and others that come first on the session's PATH, which see the real arguments once the shell has
/// filled in variables and `*`.
///
/// This is the layer that explains itself. Underneath, guard.sb has the kernel refuse the worst of it however it's
/// done, by a script or a program too.
struct Rules {
  let home: String
  /// The user's own files live here; losing one of these folders, or everything in it, is never what was meant.
  private static let homeFolders: Set<String> = [
    "desktop", "documents", "downloads", "library", "movies", "music", "pictures", "public", "applications",
    ".ssh", ".config", ".gnupg", ".aws", ".kube", ".local", ".trash",
  ]
  /// Protected folders whose contents may still be cleared out.
  private static let clearable = ["downloads", ".trash", "library/caches", "library/logs"]

  init(home: String) { self.home = Rules.normalize(home) }

  // MARK: One command

  /// Why this command is refused, or nil. `arguments[0]` is the program.
  func refusal(_ arguments: [String], cwd: String) -> String? {
    guard let program = arguments.first.map({ ($0 as NSString).lastPathComponent }), !program.isEmpty else { return nil }
    let rest = Array(arguments.dropFirst())
    // Homebrew's GNU tools: grm, gfind…
    let name = program.hasPrefix("g") && Self.gnu.contains(String(program.dropFirst())) ? String(program.dropFirst()) : program
    if let reason = Self.never[name] { return reason }
    if name.hasPrefix("newfs_") || name.hasPrefix("mkfs") { return Self.disks }

    switch name {
    case "rm", "srm", "shred", "unlink", "rmdir", "trash", "rimraf":
      let paths = Self.operands(rest)
      return deleting(paths, cwd) ?? firstWrite(paths, cwd)
    case "tee", "touch": return firstWrite(Self.operands(rest), cwd)
    case "cp", "ln", "install", "ditto": return firstWrite(Self.operands(rest).suffix(1), cwd)
    case "sed":
      if rest.contains(where: { $0.hasPrefix("-i") || $0.hasPrefix("--in-place") }) { return firstWrite(Self.operands(rest), cwd) }
    case "npx", "pnpx", "bunx":
      if let at = rest.firstIndex(of: "rimraf") { return deleting(Self.operands(Array(rest[(at + 1)...])), cwd) }
    case "mv":
      let paths = Self.operands(rest)
      if paths.last == "/dev/null" { return "This would destroy the files it moves." }
      if let reason = firstWrite(paths, cwd) { return reason }
      if rest.contains(where: { $0 == "-t" || $0.hasPrefix("--target-directory") }) {
        return covering(paths, cwd).map { "This would move \($0) away." }
      }
      return covering(Array(paths.dropLast()), cwd).map { "This would move \($0) away." }
    case "chmod", "chown", "chgrp", "chflags":
      return covering(Array(Self.operands(rest).dropFirst()), cwd, contents: rest.contains(where: Self.isRecursive))
        .map { "This would change permissions on \($0)." }
    case "find": return find(rest, cwd)
    case "rsync": return rsync(rest, cwd)
    case "dd":
      if rest.contains(where: { $0.lowercased().hasPrefix("of=/dev/") && $0.lowercased().contains("disk") }) { return Self.disks }
    case "diskutil": return diskutil(rest)
    case "launchctl":
      let reading: Set<String> = [
        "list", "print", "print-cache", "print-disabled", "blame", "error", "hostinfo", "limit", "managername",
        "managerpid", "manageruid", "getenv", "version", "variant", "help", "procinfo", "resolveport", "plist",
      ]
      if let verb = rest.first, !reading.contains(verb) { return Self.lasting }
    case "networksetup", "systemsetup":
      if let option = rest.first(where: { $0.hasPrefix("-") })?.lowercased(),
        !["-get", "-list", "-show", "-print", "-is", "-help", "-version"].contains(where: option.hasPrefix)
      { return "Network and system settings can be read, but not changed." }
    case "scutil":
      if rest.contains("--set") { return "Network and system settings can be read, but not changed." }
    case "pmset":
      if let first = rest.first, first != "-g" { return "Power settings can be read (pmset -g), but not changed." }
    case "security": return security(rest)
    case "defaults": return defaults(rest)
    case "csrutil", "fdesetup", "spctl", "profiles", "nvram", "systemextensionsctl", "kmutil":
      let reading: Set<String> = ["status", "list", "show", "-p", "-xp", "--status", "--assess", "-a", "-av", "-avv", "--verify", "isactive", "showloaded", "help"]
      if let first = rest.first, !reading.contains(first) { return Self.security }
    case "kill":
      var targets = rest
      if let first = targets.first, first.hasPrefix("-") { targets.removeFirst(["-s", "-n"].contains(first) ? min(2, targets.count) : 1) }
      if targets.contains("-1") { return "This would stop everything the user has open." }
    case "killall", "pkill": return stopping(name, rest)
    case "open": return opening(rest, cwd)
    case "osascript":
      let script = rest.joined(separator: " ").lowercased()
      if script.contains("administrator privileges") { return Self.administrator }
      if script.range(of: #"(application|app|id)\s+"(terminal|iterm2?|com\.apple\.terminal|com\.googlecode\.iterm2)""#, options: .regularExpression) != nil {
        return "Starting programs outside this session isn't allowed. Run the command here instead."
      }
      if script.range(of: #"(shut down|restart|log out|empty (the )?trash)"#, options: .regularExpression) != nil {
        return "Shutting down, restarting, logging out and emptying the Trash are left to the user."
      }
    case "docker", "podman", "nerdctl", "container": return mounting(rest, cwd)
    case "brew":
      // Services are LaunchAgents: they'd keep running after the session.
      let verbs = Self.operands(rest)
      if verbs.first == "services", let verb = verbs.dropFirst().first, !["list", "info", "help"].contains(verb) { return Self.lasting }
    default: break
    }
    return nil
  }

  private static let administrator =
    "Administrator (root) commands aren't available, so system files, accounts and settings can't be changed."
  private static let firewall = "Firewall settings are off limits."
  private static let security = "macOS security settings are off limits."
  private static let disks = "Erasing, formatting or repartitioning disks is off limits."
  private static let lasting = "Nothing may be set up to run by itself later, outside this session."
  private static let power = "Shutting down, restarting or logging out is left to the user."

  private static let gnu: Set<String> = ["rm", "rmdir", "mv", "find", "chmod", "chown", "chgrp", "dd", "shred", "unlink"]

  private static let never: [String: String] = {
    var table: [String: String] = [:]
    for name in ["sudo", "su", "doas", "login", "visudo", "authopen", "sysadminctl", "dseditgroup", "dsenableroot", "passwd", "chsh", "chpass", "chfn"] {
      table[name] = administrator
    }
    for name in ["pfctl", "socketfilterfw", "littlesnitch", "lulu"] { table[name] = firewall }
    for name in ["tccutil", "sfltool", "bless", "kextload", "kextunload", "kextutil"] { table[name] = security }
    for name in ["asr", "gpt", "fdisk", "pdisk", "apfs_unlockfv"] { table[name] = disks }
    for name in ["crontab", "at", "batch", "atrm"] { table[name] = lasting }
    for name in ["shutdown", "reboot", "halt"] { table[name] = power }
    table["tmutil"] = "Time Machine and its snapshots are off limits: they're how the user undoes a mistake."
    return table
  }()

  /// Programs that get a stand-in on the session's PATH.
  static let standIns: [String] =
    ["rm", "srm", "shred", "unlink", "rmdir", "trash", "rimraf", "mv", "chmod", "chown", "chgrp", "chflags", "find", "rsync",
     "dd", "diskutil", "launchctl", "networksetup", "systemsetup", "scutil", "pmset", "security", "defaults", "csrutil",
     "fdesetup", "spctl", "profiles", "nvram", "systemextensionsctl", "kmutil", "killall", "pkill", "open", "osascript",
     "docker", "podman", "brew", "swift", "xcodebuild", "grm", "gmv", "gfind", "gchmod", "gchown", "gdd", "gshred"] + never.keys.sorted()

  // MARK: Writing

  /// Files that may be read but not written, replaced or deleted.
  func writing(_ raw: String, cwd: String) -> String? {
    // With a slash at the end, so a folder counts as well as what's in it.
    let path = resolve(raw, cwd).lowercased() + "/", base = home.lowercased()
    if path.hasPrefix("/dev/"), path.contains("disk") { return Self.disks }
    if path.hasPrefix(base + "/library/launchagents/") { return Self.lasting }
    if path.hasPrefix(base + "/library/keychains/") { return "The user's keychains are off limits." }
    if path.hasPrefix(base + "/.ssh/"), !path.hasPrefix(base + "/.ssh/known_hosts") {
      return "The user's SSH keys and settings can't be changed."
    }
    if path.hasPrefix(base + "/library/application support/agent utilities/") || path.hasPrefix("/applications/agent utilities.app/") {
      return "Agent Utilities' own files are left to the user."
    }
    return nil
  }

  private func firstWrite(_ paths: some Sequence<String>, _ cwd: String) -> String? {
    paths.lazy.compactMap { writing($0, cwd: cwd) }.first
  }

  // MARK: Deleting and moving

  private func deleting(_ paths: [String], _ cwd: String) -> String? {
    covering(paths, cwd, contents: true).map { "This would delete \($0)." }
  }

  /// The protected folder these paths amount to, in words: the folder itself, `folder/*`, or most of what's in it.
  private func covering(_ paths: [String], _ cwd: String, contents: Bool = true) -> String? {
    var inside: [String: Int] = [:]
    for path in paths {
      if let folder = protected(resolve(path, cwd)) { return folder }
      guard contents else { continue }
      // A pattern the shell hasn't filled in yet: `~/*`, `Documents/.*`.
      let trimmed = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
      let parent = resolve((trimmed as NSString).deletingLastPathComponent, cwd)
      let last = (trimmed as NSString).lastPathComponent
      if !last.isEmpty, last.allSatisfy({ "*.?[]^!".contains($0) }), last.contains(where: { "*?[".contains($0) }),
        let folder = emptied(parent)
      { return folder }
      inside[parent, default: 0] += 1
    }
    // What `*` turned into.
    for (parent, count) in inside where count >= 5 {
      guard let folder = emptied(parent),
        let entries = try? FileManager.default.contentsOfDirectory(atPath: parent).filter({ !$0.hasPrefix(".") }),
        count * 2 >= entries.count
      else { continue }
      return folder
    }
    return nil
  }

  private func emptied(_ folder: String) -> String? {
    let low = folder.lowercased()
    if low == "/private/tmp" || Self.clearable.contains(where: { low == "\(home)/\($0)".lowercased() }) { return nil }
    return protected(folder).map { "everything in \($0)" }
  }

  /// A folder that must never go, in words; nil for anything else.
  func protected(_ path: String) -> String? {
    let low = path.lowercased(), base = home.lowercased()
    let parts = low.split(separator: "/").map(String.init)
    if parts.isEmpty { return "the whole disk" }
    if low == base { return "the home folder" }
    if parts.count == 1 { return path }
    if parts[0] == "users", parts.count == 2 { return "the home folder \(path)" }
    if low.hasPrefix(base + "/") {
      let inner = low.dropFirst(base.count + 1).split(separator: "/").map(String.init)
      if inner.count == 1, Self.homeFolders.contains(inner[0]) { return "~/\((path as NSString).lastPathComponent)" }
      if inner[0] == "library", inner.count == 2, !["caches", "logs"].contains(inner[1]) { return "~/Library/\((path as NSString).lastPathComponent)" }
      if inner[0] == "library", inner.count == 3, ["mobile documents", "cloudstorage"].contains(inner[1]) { return "the cloud folder \((path as NSString).lastPathComponent)" }
      if low.hasSuffix(".photoslibrary") { return "the photo library" }
      return nil
    }
    switch parts[0] {
    case "system", "bin", "sbin", "library", "cores", "dev": return "the system folder \(path)"
    case "usr": return parts[1] == "local" && parts.count > 3 ? nil : "the system folder \(path)"
    case "private":
      if parts[1] == "tmp" { return parts.count == 2 ? path : nil }
      if parts[1] == "var", parts.count > 2, ["folders", "tmp"].contains(parts[2]) { return parts.count == 3 ? path : nil }
      return "the system folder \(path)"
    case "opt": return parts.count == 2 ? path : nil
    case "volumes": return parts.count == 2 ? "the disk \(path)" : nil
    case "applications": return ["utilities", "agent utilities.app"].contains(parts[1]) ? path : nil
    default: return nil
    }
  }

  private func find(_ arguments: [String], _ cwd: String) -> String? {
    let deletes = arguments.contains("-delete") || arguments.indices.contains { index in
      ["-exec", "-execdir", "-ok", "-okdir"].contains(arguments[index]) && index + 1 < arguments.count
        && ["rm", "unlink", "rmdir", "mv", "shred", "srm", "trash", "chmod", "chown"].contains((arguments[index + 1] as NSString).lastPathComponent)
    }
    guard deletes else { return nil }
    // `find ~ -name .DS_Store -delete` is fine, `find ~ -delete` isn't.
    let narrows = arguments.indices.contains { index in
      if arguments[index] == "-empty" { return true }
      guard ["-name", "-iname", "-path", "-ipath", "-wholename", "-regex", "-iregex"].contains(arguments[index]), index + 1 < arguments.count,
        index == 0 || !["!", "-not"].contains(arguments[index - 1])
      else { return false }
      return arguments[index + 1].contains { !"*.?/".contains($0) }
    }
    guard !narrows else { return nil }
    let options: Set<String> = ["-H", "-L", "-P", "-E", "-X", "-d", "-s", "-x", "-f"]
    var starts = arguments.drop(while: { options.contains($0) }).prefix(while: { !$0.hasPrefix("-") && !["(", "!", "\\("].contains($0) })
    if starts.isEmpty { starts = ["."] }
    return starts.lazy.compactMap { emptied(resolve($0, cwd)) }.first.map { "This would delete \($0)." }
  }

  private func rsync(_ arguments: [String], _ cwd: String) -> String? {
    let paths = Self.operands(arguments, valued: ["-e", "-f", "--exclude", "--include", "--rsh", "--filter"])
    if arguments.contains(where: { $0 == "--del" || $0.hasPrefix("--delete") }), let target = paths.last, !Self.isRemote(target),
      let folder = protected(resolve(target, cwd))
    { return "With --delete, this would clear \(folder)." }
    if arguments.contains("--remove-source-files") { return deleting(paths.dropLast().filter { !Self.isRemote($0) }, cwd) }
    return nil
  }

  private static func isRemote(_ path: String) -> Bool {
    guard let colon = path.firstIndex(of: ":") else { return false }
    return !path[..<colon].contains("/")
  }

  // MARK: Settings, programs and disks

  private func diskutil(_ arguments: [String]) -> String? {
    guard let verb = arguments.first?.lowercased() else { return nil }
    let reading: Set<String> = [
      "list", "info", "information", "activity", "listfilesystems", "listclients", "mount", "mountdisk", "unmount", "unmountdisk", "eject", "verifyvolume", "verifydisk",
    ]
    if reading.contains(verb) { return nil }
    if ["apfs", "cs", "corestorage", "appleraid", "ar", "image"].contains(verb) {
      guard let second = arguments.dropFirst().first?.lowercased() else { return nil }
      if second.hasPrefix("list") || second.hasPrefix("info") { return nil }
    }
    return Self.disks
  }

  private func security(_ arguments: [String]) -> String? {
    let verb = arguments.first(where: { !$0.hasPrefix("-") })?.lowercased() ?? ""
    if verb.hasPrefix("delete-") || verb.hasPrefix("set-") || verb.contains("trust") || verb == "authorizationdb" || verb == "authorize" {
      return "Changing the keychain or what this Mac trusts is off limits."
    }
    if ["dump-keychain", "export"].contains(verb) || (verb.hasPrefix("find-") && verb.hasSuffix("-password") && arguments.contains { $0.hasPrefix("-") && $0.contains { "wg".contains($0) } }) {
      return "Passwords in the keychain are off limits."
    }
    return nil
  }

  private func defaults(_ arguments: [String]) -> String? {
    let rest = arguments.filter { !["-currentHost", "-host"].contains($0) }
    guard let verb = rest.first, ["write", "delete", "import", "rename"].contains(verb) else { return nil }
    let domain = rest.dropFirst().first ?? ""
    if domain.lowercased().contains("bartoszbak.org.agent-utilities") { return "Agent Utilities' own settings are left to the user." }
    if domain.contains("com.apple.alf") { return Self.firewall }
    if verb == "delete", rest.count <= 2, ["", "-g", "-globalDomain", "NSGlobalDomain", "Apple"].contains(domain) {
      return "This would reset the user's system-wide preferences."
    }
    return nil
  }

  private func stopping(_ name: String, _ arguments: [String]) -> String? {
    let everyone = arguments.contains { ["-u", "-U", "-g", "-G"].contains($0) || ($0.hasPrefix("-u") && $0.count > 2) }
    let targets = Self.operands(arguments, valued: ["-u", "-U", "-g", "-G", "-t", "-P", "-s"]).map { $0.lowercased() }
    if targets.contains(where: { ["loginwindow", "windowserver", "launchd", "agent utilities", "ssh-guard", "sshd"].contains($0) }) {
      return "This would log the user out or end this session."
    }
    if (everyone && targets.isEmpty) || (name == "pkill" && targets.contains { ["", ".", ".*", "^"].contains($0) }) {
      return "This would stop everything the user has open."
    }
    return nil
  }

  /// `open` starts things outside the session, where nothing is guarded: fine for documents, links and installed apps.
  private func opening(_ arguments: [String], _ cwd: String) -> String? {
    let outside = "Starting programs outside this session isn't allowed. Run the command here instead."
    let terminals: Set<String> = ["terminal", "iterm", "iterm2", "ghostty", "warp", "kitty", "alacritty", "wezterm", "hyper", "script editor", "automator", "system settings"]
    for (index, value) in arguments.enumerated() {
      if ["-a", "-b"].contains(value), index + 1 < arguments.count {
        let app = ((arguments[index + 1] as NSString).lastPathComponent as NSString).deletingPathExtension.lowercased()
        if terminals.contains(app) || arguments[index + 1].lowercased().hasPrefix("com.apple.terminal") { return outside }
      }
      guard !value.hasPrefix("-"), !value.contains("://") else { continue }
      let path = resolve(value, cwd).lowercased()
      if [".command", ".tool", ".terminal", ".workflow", ".scpt", ".applescript", ".pkg", ".mobileconfig"].contains(where: path.hasSuffix) { return outside }
      if path.hasSuffix(".app"), !path.hasPrefix("/applications/"), !path.hasPrefix("/system/") { return outside }
    }
    return nil
  }

  /// A container with the home folder or the disk inside can do anything to it.
  private func mounting(_ arguments: [String], _ cwd: String) -> String? {
    for (index, value) in arguments.enumerated() {
      var mount: String?
      if ["-v", "--volume", "--mount"].contains(value), index + 1 < arguments.count { mount = arguments[index + 1] }
      if value.hasPrefix("--volume=") || value.hasPrefix("--mount=") { mount = String(value.drop(while: { $0 != "=" }).dropFirst()) }
      guard var source = mount else { continue }
      if let field = source.split(separator: ",").first(where: { $0.hasPrefix("source=") || $0.hasPrefix("src=") }) {
        source = String(field.drop(while: { $0 != "=" }).dropFirst())
      } else {
        source = String(source.prefix(while: { $0 != ":" }))
      }
      guard source.hasPrefix("/") || source.hasPrefix("~") || source.hasPrefix(".") else { continue }
      if let folder = protected(resolve(source, cwd)) { return "This would give a container \(folder). Mount only the folder it needs." }
    }
    return nil
  }

  // MARK: Arguments and paths

  private static func isRecursive(_ argument: String) -> Bool {
    argument == "--recursive" || (argument.hasPrefix("-") && !argument.hasPrefix("--") && argument.contains { "rR".contains($0) })
  }

  /// What isn't an option. `valued` options take the next argument with them.
  static func operands(_ arguments: [String], valued: Set<String> = []) -> [String] {
    var found: [String] = [], skip = false, literal = false
    for argument in arguments {
      if skip { skip = false; continue }
      if !literal, argument == "--" { literal = true; continue }
      if !literal, argument.hasPrefix("-"), argument.count > 1 {
        skip = valued.contains(argument)
        continue
      }
      found.append(argument)
    }
    return found
  }

  /// Absolute, without `..`, with links followed: in the folders leading to it, and itself when it ends in a slash
  /// (`rm -rf link/` deletes what the link points to).
  func resolve(_ raw: String, _ cwd: String) -> String {
    var path = raw
    if path == "~" || path.hasPrefix("~/") { path = home + path.dropFirst() }
    if path.isEmpty { path = "." }
    if !path.hasPrefix("/") { path = cwd + "/" + path }
    let follows = path.hasSuffix("/") || path.hasSuffix("/.") || path.hasSuffix("/..")
    // Links first, then `..`: that's how the kernel reads a path.
    if follows || (path as NSString).lastPathComponent == "." { return Self.normalize(Self.real(path)) }
    let parent = (path as NSString).deletingLastPathComponent
    return Self.normalize(Self.real(parent) + "/" + (path as NSString).lastPathComponent)
  }

  /// `realpath` for as much of the path as exists.
  private static func real(_ path: String) -> String {
    var existing = path, missing: [String] = []
    while existing != "/", !existing.isEmpty {
      if let found = realpath(existing, nil) {
        defer { free(found) }
        return ([String(cString: found)] + missing.reversed()).joined(separator: "/")
      }
      let trimmed = existing.hasSuffix("/") ? String(existing.dropLast()) : existing
      missing.append((trimmed as NSString).lastPathComponent)
      existing = (trimmed as NSString).deletingLastPathComponent
    }
    return "/" + missing.reversed().joined(separator: "/")
  }

  /// One spelling per file: no `//` or `..`, `/tmp` as `/private/tmp`, and the data volume's other name left out.
  static func normalize(_ path: String) -> String {
    var parts: [Substring] = []
    for part in path.split(separator: "/") where part != "." {
      if part == ".." { _ = parts.popLast() } else { parts.append(part) }
    }
    if parts.prefix(3).map({ $0.lowercased() }) == ["system", "volumes", "data"] { parts.removeFirst(3) }
    if let first = parts.first?.lowercased(), ["tmp", "var", "etc"].contains(first) { parts.insert("private", at: 0) }
    return "/" + parts.joined(separator: "/")
  }
}
