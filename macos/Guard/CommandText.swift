import Foundation

/// Reads a command line the way a shell would, well enough to find the programs in it and what they're given:
/// quotes, `~`, `$HOME` and variables set on the way, `cd`, pipes, `$( )`, here-documents, `sh -c '…'`, `env`, `xargs`
/// and other programs that run another one. What it can't know (a script's insides, what `*` matches) is seen later by
/// the stand-ins on PATH and the kernel profile.
struct CommandText {
  let rules: Rules
  let user: String

  func refusal(_ text: String, cwd: String) -> String? {
    var state = State(cwd: cwd, variables: ["HOME": rules.home, "USER": user, "LOGNAME": user])
    return read(text, &state, depth: 0)
  }

  // MARK: Walking through the commands

  private struct State {
    var cwd: String
    var variables: [String: String]
    /// Folders to return to at the end of `( … )`.
    var outer: [String] = []
  }

  /// Where `cd "$SOMETHING"` leads when its value isn't known.
  private static let elsewhere = "/private/tmp/somewhere"

  private func read(_ text: String, _ state: inout State, depth: Int) -> String? {
    // Deeper than anyone nests on purpose.
    guard depth < 12 else { return "This command is nested too deeply to check." }
    if text.range(of: #"([\w:.]+)\s*\(\)\s*\{[^}]*\1\s*\|\s*\1[^}]*&"#, options: .regularExpression) != nil {
      return "This is a fork bomb: it would freeze the Mac."
    }
    var words: [Word] = [], redirects: [(String, Word)] = [], bodies: [String] = [], piped: [String]?
    for token in Lexer(text).tokens() + [.end(";")] {
      switch token {
      case .word(let word): words.append(word)
      case .redirect(let kind, let target): redirects.append((kind, target))
      case .body(let body): bodies.append(body)
      case .end(let mark):
        var previous = piped
        piped = nil
        if !words.isEmpty || !redirects.isEmpty {
          for word in words + redirects.map(\.1) {
            for inner in word.commands {
              var copy = state
              if let reason = read(inner, &copy, depth: depth + 1) { return reason }
            }
          }
          let spoken = words.map { expand($0, state) }
          if let reason = run(spoken, redirects.map { ($0.0, expand($0.1, state)) }, bodies, piped: previous, &state, depth) { return reason }
          if mark == "|" { previous = spoken; piped = previous }
        }
        (words, redirects, bodies) = ([], [], [])
        if mark == "(" { state.outer.append(state.cwd) }
        if mark == ")", let outer = state.outer.popLast() { state.cwd = outer }
      }
    }
    return nil
  }

  private func run(
    _ all: [String], _ redirects: [(String, String)], _ bodies: [String], piped: [String]?, _ state: inout State, _ depth: Int
  ) -> String? {
    for (kind, target) in redirects where kind.contains(">") {
      if let reason = rules.writing(target, cwd: state.cwd) { return reason }
    }
    var words = all
    while let first = words.first, ["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}", "time", "fi", "done", "esac", "coproc"].contains(first) {
      words.removeFirst()
    }
    if let first = words.first, ["export", "local", "declare", "typeset", "readonly"].contains(first) { words.removeFirst() }
    let assignments = words.prefix { $0.range(of: #"^\w+=(?s:.*)$"#, options: .regularExpression) != nil }
    words.removeFirst(assignments.count)
    guard !words.isEmpty else {
      for assignment in assignments {
        let name = String(assignment.prefix { $0 != "=" })
        state.variables[name] = String(assignment.dropFirst(name.count + 1))
      }
      return nil
    }
    if ["for", "select", "case", "function"].contains(words[0]) { return nil }

    words = unwrap(words)
    guard let program = words.first.map({ ($0 as NSString).lastPathComponent }) else { return nil }
    let rest = Array(words.dropFirst())
    let nested = { (text: String, state: State) -> String? in
      var copy = state
      return self.read(text, &copy, depth: depth + 1)
    }

    switch program {
    case "cd", "pushd":
      let target = rest.first { !$0.hasPrefix("-") || $0 == "-" } ?? rules.home
      state.cwd = target.contains("$") || target == "-" ? Self.elsewhere : rules.resolve(target + "/", state.cwd)
      return nil
    case "eval": return nested(rest.joined(separator: " "), state)
    case "trap": return rest.first.flatMap { nested($0, state) }
    case "env":
      // env -S "command with arguments"
      if let at = rest.firstIndex(of: "-S") { return nested(rest[(at + 1)...].joined(separator: " "), state) }
    case "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh":
      if let at = rest.firstIndex(where: { $0 == "--command" || ($0.hasPrefix("-") && !$0.hasPrefix("--") && $0.contains("c")) }) {
        return rest[(at + 1)...].first { !$0.hasPrefix("-") }.flatMap { nested($0, state) }
      }
      guard Rules.operands(rest).isEmpty else { return nil }
      for body in bodies + redirects.filter({ $0.0 == "<<<" }).map(\.1) {
        if let reason = nested(body, state) { return reason }
      }
      // echo "…" | sh
      if let piped, ["echo", "printf", "print"].contains(piped.first ?? "") {
        return nested(piped.dropFirst().filter { !["-e", "-n", "-r"].contains($0) }.joined(separator: " "), state)
      }
      return nil
    case "osascript":
      for script in [rest.joined(separator: "\n")] + bodies {
        for command in Self.matches(#"do\s+shell\s+script\s+"((?:[^"\\]|\\.)*)""#, script) {
          if let reason = nested(command.replacingOccurrences(of: #"\\(.)"#, with: "$1", options: .regularExpression), state) { return reason }
        }
        if let reason = rules.refusal(["osascript", script], cwd: state.cwd) { return reason }
      }
      return nil
    default:
      if program.range(of: #"^(python|node|deno|bun|ruby|perl|php)[\d.]*$"#, options: .regularExpression) != nil {
        let code = rest.firstIndex { ["-c", "-e", "-E", "-p", "-r", "--eval", "--print"].contains($0) }.map { Array(rest[($0 + 1)...].prefix(1)) } ?? []
        for text in code + bodies { if let reason = inspect(text, state) { return reason } }
        return nil
      }
    }
    return rules.refusal(words, cwd: state.cwd)
  }

  /// Takes away what only starts another program: `env A=1 nice -n 5 rm …` is `rm …`.
  private func unwrap(_ words: [String]) -> [String] {
    var words = words
    while let name = words.first.map({ ($0 as NSString).lastPathComponent }) {
      let valued: Set<String>
      var skipped = 0
      switch name {
      case "command", "builtin", "noglob", "nocorrect", "nohup", "setsid", "chronic", "unbuffer", "arch", "stdbuf", "doas":
        // `command -v rm` only asks where rm is.
        if name == "command", words.dropFirst().first.map({ ["-v", "-V"].contains($0) }) == true { return [] }
        if name == "doas" { return words }
        valued = []
      case "exec": valued = ["-a"]
      case "nice", "ionice": valued = ["-n", "-c"]
      case "time", "gtime": valued = ["-f", "-o"]
      case "caffeinate": valued = ["-t", "-w"]
      case "watch", "gwatch": valued = ["-n", "--interval"]
      case "timeout", "gtimeout": (valued, skipped) = (["-k", "-s", "--signal", "--kill-after"], 1)
      case "env": valued = ["-u", "-C", "-P"]
      case "xargs", "gxargs": valued = ["-I", "-J", "-n", "-P", "-L", "-s", "-R", "-S", "-d", "-a", "-E"]
      default: return words
      }
      if name == "env", words.contains("-S") { return words }
      var rest = Array(words.dropFirst())
      while let option = rest.first, option.hasPrefix("-"), option.count > 1 {
        rest.removeFirst()
        if option == "--" { break }
        if valued.contains(option), !rest.isEmpty { rest.removeFirst() }
      }
      if name == "env" { while let first = rest.first, first.contains("="), !first.hasPrefix("/") { rest.removeFirst() } }
      words = Array(rest.dropFirst(skipped))
    }
    return words
  }

  /// Deleting through a line of Python, Ruby, JavaScript or Perl.
  private func inspect(_ code: String, _ state: State) -> String? {
    for command in Self.matches(#"(?:os\.system|os\.popen|execSync|\bexec|\bsystem|subprocess\.\w+)\s*\(?\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')"#, code) {
      var copy = state
      if let reason = read(command, &copy, depth: 8) { return reason }
    }
    let home = #"(?:os\.)?(?:path\.)?expanduser\(|(?:pathlib\.)?Path\.home\(\)|(?:os\.)?homedir\(\)|Dir\.home|(?:os\.environ|ENV|process\.env|\$ENV|os\.getenv)(?:\.HOME|[\[({]\s*["']?HOME["']?\s*[\])}])"#
    for target in Self.matches(#"(?:rmtree|rm_rf|rm_r|remove_entry_secure|rmSync|rmdirSync|rimraf|remove_tree|\bfs\.(?:promises\.)?rm)\w*[\s(]+([^;\n]*)"#, code) {
      let marked = target.replacingOccurrences(of: home, with: " \"~\" ", options: .regularExpression)
      let parts = Self.matches(#""([^"]*)"|'([^']*)'"#, marked).filter { !$0.isEmpty }
      guard let first = parts.first else { continue }
      // expanduser("~/x") leaves the marker and the path: the path says it all.
      var path = first == "~" && parts.count > 1 && parts[1].hasPrefix("~") ? "" : first
      for part in parts.dropFirst() where path.isEmpty || !["utf8", "recursive", "force"].contains(part) {
        path = path.isEmpty ? part : path + "/" + part
      }
      if let reason = rules.refusal(["rm", "-rf", path], cwd: state.cwd) { return reason }
    }
    return nil
  }

  /// The first group that matched, for each match.
  private static func matches(_ pattern: String, _ text: String) -> [String] {
    guard let expression = try? NSRegularExpression(pattern: pattern, options: [.dotMatchesLineSeparators]) else { return [] }
    return expression.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match in
      (1..<match.numberOfRanges).lazy.compactMap { Range(match.range(at: $0), in: text).map { String(text[$0]) } }.first
    }
  }

  // MARK: Words

  private func expand(_ word: Word, _ state: State) -> String {
    var text = ""
    for (index, part) in word.parts.enumerated() {
      switch part {
      case .plain(let value):
        let alone = word.parts.count == 1
        if index == 0, value.hasPrefix("~/") || (value == "~" && alone) {
          text += rules.home + value.dropFirst()
        } else if index == 0, value.lowercased() == "~\(user)".lowercased() || value.lowercased().hasPrefix("~\(user)/".lowercased()) {
          text += rules.home + value.dropFirst(user.count + 1)
        } else {
          text += value
        }
      case .quoted(let value): text += value
      case .variable(let name, let fallback):
        if name == "PWD" { text += state.cwd } else { text += state.variables[name] ?? fallback ?? "$\(name)" }
      case .output(let command):
        let command = command.trimmingCharacters(in: .whitespaces)
        text += command == "pwd" ? state.cwd : command == "whoami" || command == "id -un" ? user : "$()"
      }
    }
    return text
  }

  fileprivate struct Word {
    enum Part {
      case plain(String)
      case quoted(String)
      /// `$NAME`, `${NAME…}`, and the value in `${NAME:-value}`.
      case variable(String, String?)
      /// `$(command)`
      case output(String)
    }
    var parts: [Part] = []
    /// Commands run to make this word: `$( )`, backticks and `<( )`.
    var commands: [String] = []
  }

  fileprivate enum Token {
    case word(Word)
    /// `>`, `>>`, `<`, `<<<` and the like with their target.
    case redirect(String, Word)
    /// A here-document's text.
    case body(String)
    case end(String)
  }

  fileprivate struct Lexer {
    private let text: [Character]
    private var at = 0

    init(_ text: String) { self.text = Array(text.replacingOccurrences(of: "\r\n", with: "\n")) }

    private func peek(_ ahead: Int = 0) -> Character? { at + ahead < text.count ? text[at + ahead] : nil }

    func tokens() -> [Token] {
      var copy = self
      return copy.read()
    }

    private mutating func read() -> [Token] {
      var tokens: [Token] = [], waiting: [(mark: String, tabs: Bool)] = []
      while let c = peek() {
        if c == "\n" {
          at += 1
          for (mark, tabs) in waiting { tokens.append(.body(heredoc(mark, tabs))) }
          waiting = []
          tokens.append(.end("\n"))
        } else if c == " " || c == "\t" {
          at += 1
        } else if c == "\\", peek(1) == "\n" {
          at += 2
        } else if c == "#" {
          while let next = peek(), next != "\n" { at += 1 }
        } else if c == "&", peek(1) == ">" {
          at += 2
          if peek() == ">" { at += 1 }
          skipBlanks()
          tokens.append(.redirect(">", word()))
        } else if ";|&()".contains(c) {
          at += 1
          if c == "|", peek() == "&" { at += 1 }
          let double = (c == "|" || c == "&" || c == ";") && peek() == c
          if double { at += 1 }
          tokens.append(.end(double ? "\(c)\(c)" : String(c)))
        } else if (c == "<" || c == ">"), peek(1) != "(" {
          let start = at
          while let next = peek(), "<>&|-".contains(next), at - start < 3 {
            // `>&2`, `<<-`, `<<<`
            if next == "-", String(text[start..<at]) != "<<" { break }
            if next == "|", text[start] != ">" { break }
            at += 1
          }
          let mark = String(text[start..<at])
          skipBlanks()
          let target = word()
          if mark == "<<" || mark == "<<-" {
            waiting.append((target.parts.map(Self.plain).joined(), mark == "<<-"))
          } else if !mark.hasSuffix("&") {
            tokens.append(.redirect(mark, target))
          }
        } else if c.isNumber, let end = redirectDigits() {
          at = end
        } else {
          let before = at
          let found = word()
          if at == before { at += 1 } else { tokens.append(.word(found)) }
        }
      }
      return tokens
    }

    private static func plain(_ part: Word.Part) -> String {
      switch part {
      case .plain(let text), .quoted(let text): text
      case .variable(let name, _): "$\(name)"
      case .output: ""
      }
    }

    /// `2` in `2>file`.
    private func redirectDigits() -> Int? {
      var end = at
      while end < text.count, text[end].isNumber { end += 1 }
      return end < text.count && (text[end] == ">" || text[end] == "<") ? end : nil
    }

    private mutating func skipBlanks() { while let c = peek(), c == " " || c == "\t" { at += 1 } }

    private mutating func heredoc(_ mark: String, _ tabs: Bool) -> String {
      var lines: [String] = []
      while at < text.count {
        var line = ""
        while let c = peek(), c != "\n" { line.append(c); at += 1 }
        at += 1
        if tabs { line = String(line.drop { $0 == "\t" }) }
        if line == mark { break }
        lines.append(line)
      }
      return lines.joined(separator: "\n")
    }

    private mutating func word() -> Word {
      var word = Word(), plain = ""
      func flush() { if !plain.isEmpty { word.parts.append(.plain(plain)); plain = "" } }
      loop: while let c = peek() {
        switch c {
        case " ", "\t", "\n", ";", "|", "&", ")": break loop
        case "(":
          break loop
        case "<", ">":
          // `<(command)`
          guard plain.isEmpty, word.parts.isEmpty, peek(1) == "(" else { break loop }
          at += 1
          let command = parenthesized()
          word.commands.append(command)
          word.parts.append(.output(command))
        case "\\":
          if let next = peek(1) {
            // An escaped character is itself, never a pattern or a tilde; `\rm` skips an alias.
            flush()
            if next != "\n" { word.parts.append(.quoted(String(next))) }
          }
          at += 2
        case "'":
          flush()
          at += 1
          var value = ""
          while let next = peek(), next != "'" { value.append(next); at += 1 }
          at += 1
          word.parts.append(.quoted(value))
        case "\"":
          flush()
          at += 1
          quoted(&word)
        case "$", "`":
          flush()
          dollar(&word)
        default:
          plain.append(c)
          at += 1
        }
      }
      flush()
      return word
    }

    private mutating func quoted(_ word: inout Word) {
      var value = ""
      func flush() { if !value.isEmpty { word.parts.append(.quoted(value)); value = "" } }
      while let c = peek(), c != "\"" {
        if c == "\\", let next = peek(1) {
          if "\"\\$`".contains(next) { value.append(next) } else if next != "\n" { value.append(c); value.append(next) }
          at += 2
        } else if c == "$" || c == "`" {
          flush()
          dollar(&word)
        } else {
          value.append(c)
          at += 1
        }
      }
      at += 1
      flush()
      if word.parts.isEmpty { word.parts.append(.quoted("")) }
    }

    /// `$NAME`, `${NAME…}`, `$(command)`, `` `command` `` or a lone `$`.
    private mutating func dollar(_ word: inout Word) {
      if peek() == "`" {
        at += 1
        var command = ""
        while let c = peek(), c != "`" {
          if c == "\\", let next = peek(1), "`\\$".contains(next) { at += 1; command.append(next) } else { command.append(c) }
          at += 1
        }
        at += 1
        word.commands.append(command)
        word.parts.append(.output(command))
        return
      }
      at += 1
      switch peek() {
      case "(":
        let command = parenthesized()
        // $(( 1 + 2 )) is a sum
        if !command.hasPrefix("(") { word.commands.append(command) }
        word.parts.append(.output(command))
      case "{":
        at += 1
        var inside = "", depth = 1
        while let c = peek() {
          if c == "{" { depth += 1 }
          if c == "}" { depth -= 1 }
          at += 1
          if depth == 0 { break }
          inside.append(c)
        }
        let name = String(inside.prefix { $0.isLetter || $0.isNumber || $0 == "_" })
        let more = inside.dropFirst(name.count)
        let fallback = more.hasPrefix(":-") || more.hasPrefix(":=") ? String(more.dropFirst(2)) : more.hasPrefix("-") ? String(more.dropFirst()) : nil
        word.parts.append(.variable(name, fallback))
        for inner in Lexer(String(more)).tokens() { if case .word(let found) = inner { word.commands += found.commands } }
      case "'":
        // $'…'
        at += 1
        var value = ""
        while let c = peek(), c != "'" { value.append(c); at += c == "\\" ? 2 : 1 }
        at += 1
        word.parts.append(.quoted(value))
      case let c? where c.isLetter || c == "_":
        var name = ""
        while let next = peek(), next.isLetter || next.isNumber || next == "_" { name.append(next); at += 1 }
        word.parts.append(.variable(name, nil))
      case let c? where "?#@*!$-0123456789".contains(c):
        at += 1
        word.parts.append(.variable(String(c), nil))
      default: word.parts.append(.plain("$"))
      }
    }

    /// From `(` to its `)`, with quotes inside respected. Leaves out the parentheses.
    private mutating func parenthesized() -> String {
      at += 1
      var inside = "", depth = 1, quote: Character?
      while let c = peek() {
        at += 1
        if c == "\\", let next = peek() { inside.append(c); inside.append(next); at += 1; continue }
        if let open = quote { if c == open { quote = nil } } else if c == "'" || c == "\"" { quote = c } else if c == "(" { depth += 1 } else if c == ")" {
          depth -= 1
          if depth == 0 { break }
        }
        inside.append(c)
      }
      return inside
    }
  }
}
