import Darwin
import Foundation

// ssh-guard runs everything an SSH session asks for (RemoteShell.swift makes it the ForceCommand of the session's sshd).
//
//   ssh-guard session <folder>    the command in SSH_ORIGINAL_COMMAND, or a shell, checked and put in the sandbox
//   ssh-guard prepare <folder>    makes <folder>/bin with the stand-ins for rm, mv, diskutil…
//   rm, mv, diskutil… (links)     checks the arguments, then runs the real program
//   ssh-guard check <command>     says whether a command would be refused, without running it

/// Written by the app into the session's folder.
struct Session: Codable {
  let id: String
  let home: String
  let user: String
  let shell: String
  /// The PATH of the user's own terminal.
  let path: String
  let log: String
  /// Where the app runs Homebrew for the session (see brokered).
  var broker: String?
}

/// Homebrew sandboxes its own installs, and macOS can't start a sandbox inside one: the app runs these for the session.
let brokeredBrew: Set<String> = ["install", "reinstall", "upgrade", "postinstall"]

func complain(_ message: String) {
  FileHandle.standardError.write(Data((message + "\n").utf8))
}

func refuse(_ reason: String, program: String? = nil) -> Never {
  complain("Blocked by Agent Utilities: \(reason) \(program.map { "`\($0)` wasn't run" } ?? "Nothing was run").")
  exit(126)
}

/// Replaces this process. Only returns when that failed.
func execute(_ path: String, _ arguments: [String]) {
  var pointers = arguments.map { strdup($0) }
  pointers.append(nil)
  execv(path, pointers)
}

func realPath(_ path: String) -> String? {
  guard let found = realpath(path, nil) else { return nil }
  defer { free(found) }
  return String(cString: found)
}

func standIn(_ name: String) -> Never {
  let session = ProcessInfo.processInfo.environment["AGENT_UTILITIES_SESSION"].map(load)
  let rules = Rules(home: session?.home ?? NSHomeDirectory())
  var arguments = Array(CommandLine.arguments.dropFirst())
  if let reason = rules.refusal([name] + arguments, cwd: FileManager.default.currentDirectoryPath) {
    if let session { note(session, "BLOCKED", ([name] + arguments).joined(separator: " ")) }
    refuse(reason, program: name)
  }
  if name == "brew", let broker = session?.broker, let verb = arguments.first(where: { !$0.hasPrefix("-") }), brokeredBrew.contains(verb) {
    brokered(broker, arguments)
  }
  arguments = unsandboxed(name, arguments)
  let own = Bundle.main.executablePath.flatMap(realPath)
  let path = ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
  for folder in path.split(separator: ":") {
    let candidate = "\(folder)/\(name)"
    guard access(candidate, X_OK) == 0, realPath(candidate) != own else { continue }
    execute(candidate, [name] + arguments)
    // A script without a first line: let a shell run it, as a shell would.
    if errno == ENOEXEC { execute("/bin/sh", ["sh", candidate] + arguments) }
    complain("\(name): \(String(cString: strerror(errno)))")
    exit(126)
  }
  complain("\(name): command not found")
  exit(127)
}

/// SwiftPM and Xcode put package manifests and plugins in a sandbox of their own, which can't start inside the
/// session's: these switches tell them not to (the session's sandbox still applies).
func unsandboxed(_ name: String, _ arguments: [String]) -> [String] {
  switch name {
  case "swift":
    guard let verb = arguments.first, ["build", "test", "run", "package"].contains(verb), !arguments.contains("--disable-sandbox") else { break }
    return [verb, "--disable-sandbox"] + arguments.dropFirst()
  case "xcodebuild":
    guard !arguments.contains(where: { $0.hasPrefix("-IDEPackageSupportDisableManifestSandbox") }), !arguments.isEmpty else { break }
    return ["-IDEPackageSupportDisableManifestSandbox=YES"] + arguments
  default: break
  }
  return arguments
}

/// Asks the app to run `brew` with these arguments, on this process's own input and output, and exits as it does.
func brokered(_ socketPath: String, _ arguments: [String]) -> Never {
  let connection = socket(AF_UNIX, SOCK_STREAM, 0)
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  withUnsafeMutableBytes(of: &address.sun_path) { socketPath.utf8CString.withUnsafeBytes($0.copyMemory) }
  let connected = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(connection, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
  }
  guard connection >= 0, connected == 0 else {
    complain("brew: Agent Utilities couldn't run Homebrew for this session (\(String(cString: strerror(errno)))).")
    exit(1)
  }
  let environment = ProcessInfo.processInfo.environment.filter {
    $0.key.hasPrefix("HOMEBREW_") || ["PATH", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "CI", "COLUMNS", "TMPDIR", "AGENT_UTILITIES_SESSION"].contains($0.key)
  }
  let request: [String: Any] = ["arguments": arguments, "cwd": FileManager.default.currentDirectoryPath, "environment": environment]
  guard let body = try? JSONSerialization.data(withJSONObject: request), body.count < 60_000 else { exit(1) }
  var message = withUnsafeBytes(of: UInt32(body.count).bigEndian) { Data($0) } + body
  // Standard input, output and error go along, so brew talks to the agent directly.
  var control = [UInt8](repeating: 0, count: 24)
  control.withUnsafeMutableBytes { raw in
    raw.storeBytes(of: UInt32(12 + 3 * 4), toByteOffset: 0, as: UInt32.self)
    raw.storeBytes(of: SOL_SOCKET, toByteOffset: 4, as: Int32.self)
    raw.storeBytes(of: SCM_RIGHTS, toByteOffset: 8, as: Int32.self)
    for fd in 0..<3 { raw.storeBytes(of: Int32(fd), toByteOffset: 12 + fd * 4, as: Int32.self) }
  }
  let sent = message.withUnsafeMutableBytes { bytes in
    control.withUnsafeMutableBytes { control in
      var part = iovec(iov_base: bytes.baseAddress, iov_len: bytes.count)
      return withUnsafeMutablePointer(to: &part) { part in
        var header = msghdr(
          msg_name: nil, msg_namelen: 0, msg_iov: part, msg_iovlen: 1, msg_control: control.baseAddress,
          msg_controllen: socklen_t(control.count), msg_flags: 0)
        return sendmsg(connection, &header, 0)
      }
    }
  }
  guard sent == message.count else { exit(1) }
  // Then the exit status. If this process is stopped, the closed connection stops brew.
  var status: Int32 = 0, got = 0
  while got < 4 {
    let count = withUnsafeMutableBytes(of: &status) { read(connection, $0.baseAddress! + got, 4 - got) }
    if count < 0, errno == EINTR { continue }
    guard count > 0 else { exit(1) }
    got += count
  }
  exit(Int32(bigEndian: status))
}

func load(_ folder: String) -> Session {
  guard let data = FileManager.default.contents(atPath: folder + "/session.json"), let session = try? JSONDecoder().decode(Session.self, from: data) else {
    complain("This SSH session has ended.")
    exit(255)
  }
  return session
}

func prepare(_ folder: String) {
  let session = load(folder), bin = folder + "/bin"
  guard let own = Bundle.main.executablePath.flatMap(realPath) else { exit(1) }
  try? FileManager.default.createDirectory(atPath: bin, withIntermediateDirectories: true)
  // Only for what this Mac has, so a program that isn't installed is still "not found".
  for name in Rules.standIns where session.path.split(separator: ":").contains(where: { access("\($0)/\(name)", X_OK) == 0 }) {
    symlink(own, "\(bin)/\(name)")
  }
}

func note(_ session: Session, _ what: String, _ command: String) {
  let file = open(session.log, O_WRONLY | O_APPEND | O_CREAT, 0o600)
  guard file >= 0 else { return }
  let shown = command.count > 4000 ? command.prefix(4000) + "… (\(command.count) characters)" : Substring(command)
  let line = "\(Date().ISO8601Format()) \(session.id.prefix(8)) \(what) \(shown.replacingOccurrences(of: "\n", with: "\\n"))\n"
  // One write, so lines of commands running side by side don't mix.
  _ = Array(line.utf8).withUnsafeBytes { write(file, $0.baseAddress, $0.count) }
  close(file)
}

/// Leaves the user room to open programs when something here starts processes without end.
func limitProcesses() {
  var most: Int32 = 0, size = MemoryLayout<Int32>.size
  var limit = rlimit()
  guard sysctlbyname("kern.maxprocperuid", &most, &size, nil, 0) == 0, getrlimit(RLIMIT_NPROC, &limit) == 0 else { return }
  limit.rlim_max = min(limit.rlim_max, rlim_t(most) * 4 / 5)
  limit.rlim_cur = min(limit.rlim_cur, limit.rlim_max)
  setrlimit(RLIMIT_NPROC, &limit)
}

func run(_ folder: String) -> Never {
  let session = load(folder)
  let command = ProcessInfo.processInfo.environment["SSH_ORIGINAL_COMMAND"]
  unsetenv("SSH_ORIGINAL_COMMAND")
  // sshd made a process group of its own for this command: ending the session from the Mac stops what's in it.
  FileManager.default.createFile(atPath: "\(folder)/running/\(getsid(0))", contents: nil)

  setenv("AGENT_UTILITIES_SESSION", folder, 1)
  setenv("PATH", "\(folder)/bin:\(session.path)", 1)
  if getenv("LANG") == nil { setenv("LANG", "en_US.UTF-8", 1) }
  var temporary = [CChar](repeating: 0, count: Int(PATH_MAX))
  if confstr(_CS_DARWIN_USER_TEMP_DIR, &temporary, temporary.count) > 0 { setenv("TMPDIR", String(cString: temporary), 1) }
  limitProcesses()

  var start: [String]
  if let command {
    if command.hasPrefix("/usr/libexec/sftp-server") {
      start = ["/usr/libexec/sftp-server"]
      note(session, "ran", "sftp")
    } else {
      if let reason = CommandText(rules: Rules(home: session.home), user: session.user).refusal(command, cwd: session.home) {
        note(session, "BLOCKED", command)
        refuse(reason)
      }
      note(session, "ran", command)
      start = [session.shell, "-c", command]
    }
  } else {
    note(session, "ran", "an interactive shell")
    // Not a login shell: /etc/zprofile would put the system's folders ahead of the stand-ins.
    start = [session.shell, "-i"]
  }
  execute("/usr/bin/sandbox-exec", ["sandbox-exec", "-p", Profile(home: session.home).text] + start)
  complain("The shell couldn't start: \(String(cString: strerror(errno)))")
  exit(255)
}

let name = (CommandLine.arguments[0] as NSString).lastPathComponent
guard name == "ssh-guard" else { standIn(name) }
switch (CommandLine.arguments.dropFirst().first, CommandLine.arguments.dropFirst(2).first) {
case ("session", let folder?): run(folder)
case ("prepare", let folder?): prepare(folder)
case ("check", let command?):
  let text = CommandText(rules: Rules(home: NSHomeDirectory()), user: NSUserName())
  if let reason = text.refusal(command, cwd: FileManager.default.currentDirectoryPath) { refuse(reason) }
  print("Allowed")
default:
  complain("ssh-guard is part of Agent Utilities.")
  exit(64)
}
