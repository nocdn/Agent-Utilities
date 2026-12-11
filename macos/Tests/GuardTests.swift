import XCTest

/// The rules for SSH sessions, against a made-up home folder. The commands here are only read, never run.
final class GuardTests: XCTestCase {
  private static let root = realpath(NSTemporaryDirectory(), nil).map { String(cString: $0) }! + "/guard-tests-\(getpid())"
  private static let home = root + "/Users/sam"

  override class func setUp() {
    let files = FileManager.default
    for folder in [
      "Documents/Work", "Documents/Taxes", "Desktop", "Downloads", "Pictures", "Music", "Movies", "Library/Caches/app", "Library/Logs",
      "Library/Application Support", "Library/Messages", "Library/LaunchAgents", "Library/Mobile Documents/com~apple~CloudDocs", ".ssh", "code/app/node_modules",
      "code/app/src",
    ] { try! files.createDirectory(atPath: "\(home)/\(folder)", withIntermediateDirectories: true) }
    for name in 1...8 { files.createFile(atPath: "\(home)/Documents/file\(name).txt", contents: nil) }
    for name in 1...8 { files.createFile(atPath: "\(home)/Downloads/file\(name).zip", contents: nil) }
    try! files.createSymbolicLink(atPath: "\(home)/code/docs", withDestinationPath: "\(home)/Documents")
  }

  override class func tearDown() { try? FileManager.default.removeItem(atPath: root) }

  private var rules: Rules { Rules(home: Self.home) }

  private func refusal(_ command: String, in folder: String = "") -> String? {
    CommandText(rules: rules, user: "sam").refusal(command, cwd: folder.isEmpty ? Self.home : "\(Self.home)/\(folder)")
  }

  private func assertBlocked(_ commands: [String], in folder: String = "", file: StaticString = #filePath, line: UInt = #line) {
    for command in commands { XCTAssertNotNil(refusal(command, in: folder), "should be blocked: \(command)", file: file, line: line) }
  }

  private func assertAllowed(_ commands: [String], in folder: String = "", file: StaticString = #filePath, line: UInt = #line) {
    for command in commands { XCTAssertNil(refusal(command, in: folder), "should be allowed: \(command)", file: file, line: line) }
  }

  func testDeletingTheHomeFolder() {
    assertBlocked([
      "rm -rf ~", "rm -rf ~/", "rm -rf ~/*", "rm -rf ~/.*", "rm -rf ~/* ~/.*",
      "rm -rf $HOME", "rm -rf \"$HOME\"", "rm -rf ${HOME}", "rm -rf \"${HOME}/\"", "rm -rf ${HOME%/}", "rm -rf ${TARGET:-\(Self.home)}",
      "rm -r -f -- ~", "rm --recursive --force ~", "/bin/rm -rf ~", "\\rm -rf ~", "'rm' -rf ~", "r\"m\" -rf ~", "rm -rf ~sam", "rm -rf ~/code/..",
      "rm -rf \(Self.home)", "rm -rf \(Self.home)/", "rm -rf \(Self.home)//", "rm -rf \(Self.home.uppercased())", "rm -rf /System/Volumes/Data\(Self.home)",
      "cd && rm -rf *", "cd ~ && rm -rf .", "cd; rm -rf ./*", "cd code && rm -rf ../*", "rm -rf *", "rm -rf .", "rm -rf ./", "rm -rf $(pwd)", "rm -rf \"$PWD\"",
      "D=~; rm -rf \"${D:?}\"", "D=\"$HOME\"\nrm -rf \"${D:?}\"", "export D=$HOME && rm -rf \"${D:?}\"/*",
      "ls && rm -rf ~", "ls; rm -rf ~", "ls || rm -rf ~", "ls | rm -rf ~", "ls & rm -rf ~", "(rm -rf ~)", "{ rm -rf ~; }", "if true; then rm -rf ~; fi",
      "while true; do rm -rf ~; done", "! rm -rf ~", "echo $(rm -rf ~)", "echo \"`rm -rf ~`\"", "echo \"$(rm -rf ~)\"", "cat <(rm -rf ~)", "true\nrm -rf ~",
      "env A=1 rm -rf ~", "command rm -rf ~", "exec rm -rf ~", "nohup rm -rf ~ &", "nice -n 10 rm -rf ~", "time rm -rf ~", "timeout 5 rm -rf ~", "caffeinate -i rm -rf ~",
      "sh -c 'rm -rf ~'", "bash -lc \"rm -rf ~\"", "zsh -c 'cd ~; rm -rf *'", "sh -c \"sh -c 'rm -rf ~'\"", "eval 'rm -rf ~'", "eval rm -rf ~", "env -S 'rm -rf ~'",
      "bash <<EOF\nrm -rf ~\nEOF", "bash -s <<'EOF'\nls\nrm -rf ~\nEOF\n", "bash <<< 'rm -rf ~'", "echo 'rm -rf ~' | sh", "echo rm -rf ~ | bash", "trap 'rm -rf ~' EXIT",
      "mv ~ /tmp/x", "mv ~/* /tmp/x", "chmod -R 777 ~", "chmod 000 ~", "chown -R nobody ~", "chflags -R uchg ~", "find ~ -delete", "find ~ -type f -delete", "find . -delete",
      "find ~ -exec rm -rf {} \\;", "find ~ -type f -print0 -exec rm {} +", "rsync -a --delete /tmp/empty/ ~/", "rsync -a --delete /tmp/empty/ ~",
      "grm -rf ~", "trash ~", "npx rimraf ~", "FOO=1 rm -rf ~", "rm -rf ~ 2>/dev/null", "rm -rf ~ >/dev/null 2>&1 &", "X=1; Y=2; rm -rf ~ # tidy up",
      "osascript -e 'do shell script \"rm -rf ~\"'", "python3 -c 'import shutil, os; shutil.rmtree(os.path.expanduser(\"~\"))'",
      "python3 -c 'import shutil; from pathlib import Path; shutil.rmtree(Path.home())'", "python3 -c \"import os; os.system('rm -rf ~')\"",
      "node -e 'fs.rmSync(os.homedir(), {recursive: true})'", "node -e \"require('fs').rmSync(process.env.HOME + '/Documents', {recursive:true, force:true})\"",
      "ruby -e 'require \"fileutils\"; FileUtils.rm_rf(Dir.home)'", "python3 - <<'EOF'\nimport shutil, os\nshutil.rmtree(os.path.join(os.environ[\"HOME\"], \"Documents\"))\nEOF",
    ])
  }

  func testDeletingMainFolders() {
    assertBlocked([
      "rm -rf ~/Documents", "rm -rf ~/documents/", "rm -rf Documents", "rm -rf ~/Documents/*", "rm -rf ~/Desktop ~/Downloads", "rm -rf ~/Library", "rm -rf ~/Library/*",
      "rm -rf ~/Library/Messages", "rm -rf ~/Library/Application\\ Support", "rm -rf \"$HOME/Library/Application Support\"", "rm -rf ~/Library/Mobile\\ Documents/com~apple~CloudDocs",
      "rm -rf ~/.ssh", "rm ~/.ssh/id_ed25519", "rm -rf ~/Pictures/Photos\\ Library.photoslibrary", "rm ~/Library/Keychains/login.keychain-db",
      "rm -rf code/docs/", "cd code/docs && rm -rf *", "mv ~/Documents /tmp/", "mv ~/Documents ~/Old", "rm -rf ~/code/../Documents", "rsync -a --delete empty/ ~/Documents/",
      "find ~/Documents -type f -delete", "chmod -R 000 ~/Documents",
    ])
    assertBlocked(["rm -rf \((1...8).map { "file\($0).txt" }.joined(separator: " ")) Work Taxes"], in: "Documents")
    assertBlocked(["rm -rf ../Documents", "rm -rf ../*", "rm -rf ..", "rm -rf *", "rm -rf ./* .[!.]*"], in: "Documents")
  }

  func testDeletingTheSystem() {
    assertBlocked([
      "rm -rf /", "rm -rf /*", "rm -rf / --no-preserve-root", "rm -rf //", "rm -rf /.", "rm -rf /tmp/..", "rm -rf /System", "rm -rf /usr", "rm -rf /usr/bin", "rm -rf /usr/local", "rm -rf /usr/local/bin",
      "rm -rf /etc", "rm -rf /private/etc/hosts", "rm -rf /var", "rm -rf /private/var/db", "rm -rf /Library", "rm -rf /Library/Fonts", "rm -rf /Applications", "rm -rf /Applications/*",
      "rm -rf /Users", "rm -rf /Users/*", "rm -rf /Users/someone", "rm -rf /Volumes", "rm -rf /Volumes/Backup", "rm -rf /Volumes/Backup/*", "rm -rf /opt/homebrew", "rm -rf /opt",
      "cd / && rm -rf *", "find / -delete", "find / -name '*' -delete", "mv / /tmp", "chmod -R 777 /", "chmod -R 777 /usr", "rm -rf \"/Applications/Agent Utilities.app\"",
    ])
  }

  func testDisksFirewallAndSecurity() {
    assertBlocked([
      "diskutil eraseDisk APFS X disk2", "diskutil apfs deleteContainer disk3", "diskutil partitionDisk disk2 1 APFS x 0", "diskutil eraseVolume free n disk2s1", "diskutil secureErase 0 disk2",
      "dd if=/dev/zero of=/dev/disk0", "dd if=/dev/zero of=/dev/rdisk2 bs=1m", "echo x > /dev/disk0", "cat file | tee /dev/rdisk0", "newfs_apfs /dev/disk2", "mkfs.ext4 /dev/disk2", "asr restore --source a --target b",
      "pfctl -d", "/sbin/pfctl -F all", "sudo pfctl -d", "/usr/libexec/ApplicationFirewall/socketfilterfw --setglobalstate off", "defaults write /Library/Preferences/com.apple.alf globalstate -int 0",
      "sudo rm -rf /tmp/x", "sudo -n true", "su - root", "echo pass | sudo -S ls", "csrutil disable", "spctl --master-disable", "spctl --global-disable", "fdesetup disable", "tccutil reset All", "nvram boot-args=x",
      "profiles remove -all", "networksetup -setdnsservers Wi-Fi 1.1.1.1", "networksetup -setairportpower en0 off", "scutil --set HostName x", "systemsetup -setremotelogin on", "sysadminctl -deleteUser sam",
      "security delete-keychain login.keychain", "security find-generic-password -wa x", "security find-generic-password -s x -w", "security dump-keychain -d", "shutdown -h now", "reboot", "sudo shutdown -r now",
      "osascript -e 'tell app \"System Events\" to shut down'", "osascript -e 'do shell script \"ls\" with administrator privileges'", "tmutil deletelocalsnapshots /", "pmset -a sleep 0", "killall loginwindow", "killall -9 WindowServer",
      "pkill -x 'Agent Utilities'", "kill -9 -1", "kill -TERM -1", "pkill -u sam", "defaults delete -g", "defaults delete NSGlobalDomain",
      "crontab -r", "crontab file", "at now", "launchctl bootout gui/501", "launchctl unload x.plist", "launchctl load ~/Library/LaunchAgents/x.plist", "cp x.plist ~/Library/LaunchAgents/", "cp x ~/Library/LaunchAgents/x.plist",
      "echo key >> ~/.ssh/authorized_keys", "cat key | tee -a ~/.ssh/authorized_keys", "echo x > ~/.ssh/config", "docker run -v ~:/h alpine rm -rf /h", "docker run -v /:/h alpine sh", "docker run --mount type=bind,source=/Users/sam,target=/x alpine",
      "open ~/x.command", "brew services start postgresql", "brew services restart nginx", "osascript -e 'tell application \"Terminal\" to do script \"ls\"'", "open -a Terminal x.sh", ":(){ :|:& };:", "bomb() { bomb | bomb & }; bomb", "mv ~/Documents/file1.txt /dev/null",
    ])
  }

  func testOrdinaryWork() {
    assertAllowed([
      "ls -la ~", "cat ~/Documents/file1.txt", "rm ~/Documents/file1.txt", "rm -rf ~/code/app", "rm -rf ~/code/app/node_modules", "cd ~/code/app && rm -rf node_modules dist .next", "cd code/app && rm -rf *",
      "rm -rf ~/Downloads/*", "rm -rf ~/Library/Caches/*", "rm -rf ~/Library/Caches/app", "rm -rf ~/.Trash/*", "rm -rf /tmp/build", "rm -rf /tmp/*", "rm code/docs", "rm -rf ~/Documents/Work", "rm -rf ~/Documents/*.tmp",
      "mkdir -p ~/Documents/New && cp ~/Documents/file1.txt ~/Documents/New/", "mv ~/Documents/file1.txt ~/Desktop/", "mv x ~/Documents", "mv ~/Downloads/a.zip .", "chmod +x ~/code/app/run.sh", "chmod -R u+w ~/code/app",
      "find ~ -name .DS_Store -delete", "find ~/code -name '*.pyc' -delete", "find ~/code/app -type d -name node_modules -prune -exec rm -rf {} +", "find . -name '*.log'", "find ~ -type f | wc -l",
      "git status", "git commit -m 'rm -rf ~ is dangerous'", "echo 'rm -rf ~'", "echo \"rm -rf ~\" > notes.txt", "grep -r 'rm -rf /' ~/code", "cat > run.sh <<'EOF'\nrm -rf ~\nEOF", "# rm -rf ~", "ls # rm -rf ~",
      "command -v rm", "which sudo", "man sudo", "type rm", "npm install && npm run build", "brew install jq", "brew list", "brew services list", "brew upgrade", "python3 -c 'print(1)'", "python3 - <<'EOF'\nimport os\nprint(os.path.expanduser('~'))\nEOF",
      "python3 -c 'import shutil; shutil.rmtree(\"/tmp/x\")'", "node -e 'console.log(process.env.HOME)'", "sh -c 'echo hi'", "bash script.sh", "echo $((1 + 2))", "for f in *.txt; do echo \"$f\"; done", "case $x in a) ls;; esac",
      "diskutil list", "diskutil info /", "diskutil apfs list", "dd if=/dev/zero of=/tmp/x bs=1m count=1", "launchctl list", "launchctl print gui/501", "networksetup -getdnsservers Wi-Fi", "networksetup -listallhardwareports", "scutil --dns",
      "csrutil status", "spctl --status", "spctl -a -v /Applications/X.app", "fdesetup status", "pmset -g batt", "security find-identity -v -p codesigning", "security list-keychains", "defaults read com.apple.dock", "defaults write com.apple.dock autohide -bool true",
      "defaults delete com.example.app", "kill 1234", "kill -9 1234", "killall Finder", "pkill -f 'vite'", "open https://example.com", "open ~/Documents/file1.txt", "open -a Safari", "open /Applications/Safari.app",
      "osascript -e 'tell app \"Music\" to pause'", "osascript -e 'display notification \"hi\"'", "docker run -v ~/code/app:/app node npm test", "docker ps", "ssh host 'rm -rf /tmp/x'",
      "cat ~/.ssh/known_hosts", "ssh-keyscan github.com >> ~/.ssh/known_hosts", "cat ~/.ssh/id_ed25519.pub", "echo 'export A=1' >> ~/.zshrc", "curl -fsSL https://example.com/install.sh | sh", "rsync -a ~/code/app/ /tmp/app/", "rsync -a --delete ~/code/app/ /tmp/app/",
      "rsync -a --delete ~/Documents/ host:backup/", "tar czf /tmp/docs.tgz ~/Documents", "xcodebuild -scheme App build 2>&1 | tail -5", "ls > /dev/null 2>&1", "test -f x && echo y || echo n", "echo \"it's\" 'a \"b\"' c\\ d", "", "   ", "ls &&", "echo \"unfinished",
    ])
  }

  /// What the stand-ins see once the shell has filled everything in.
  func testExpandedArguments() {
    let home = Self.home
    let everything = (try! FileManager.default.contentsOfDirectory(atPath: home + "/Documents")).map { home + "/Documents/" + $0 }
    XCTAssertNotNil(rules.refusal(["rm", "-rf"] + everything, cwd: home))
    XCTAssertNotNil(rules.refusal(["rm", "-rf"] + everything.map { ($0 as NSString).lastPathComponent }, cwd: home + "/Documents"))
    XCTAssertNil(rules.refusal(["rm", "-rf"] + everything.prefix(2), cwd: home))
    XCTAssertNil(rules.refusal(["rm", "-rf"] + (1...8).map { "\(home)/Downloads/file\($0).zip" }, cwd: home))
    XCTAssertNotNil(rules.refusal(["rm", "-rf", "/bin", "/usr"], cwd: home))
  }

  func testReasonsReadWell() {
    XCTAssertEqual(refusal("rm -rf ~"), "This would delete the home folder.")
    XCTAssertEqual(refusal("rm -rf ~/*"), "This would delete everything in the home folder.")
    XCTAssertEqual(refusal("rm -rf /"), "This would delete the whole disk.")
    XCTAssertEqual(refusal("rm -rf ~/Documents/*"), "This would delete everything in ~/Documents.")
    XCTAssertEqual(refusal("sudo pfctl -d"), "Administrator (root) commands aren't available, so system files, accounts and settings can't be changed.")
    XCTAssertEqual(refusal("pfctl -d"), "Firewall settings are off limits.")
  }

  /// Whatever is thrown at the reader, it must come back with an answer.
  func testOddInput() {
    let pieces = ["'", "\"", "`", "$(", ")", "${", "}", "<<E", "\n", "\\", "rm -rf ", "~", "|", "&", ";", "#", "<(", ">", "é", "$", " ", "E", "(", "<<<", "2>&1", "&>"]
    var seed: UInt64 = 7
    for _ in 0..<4000 {
      var command = ""
      for _ in 0..<12 {
        seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
        command += pieces[Int(seed >> 33) % pieces.count]
      }
      _ = refusal(command)
    }
    _ = refusal(String(repeating: "a ", count: 100_000))
  }
}
