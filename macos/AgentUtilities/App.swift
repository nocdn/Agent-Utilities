import AppKit
import ServiceManagement
import SwiftUI

@main
enum AgentUtilitiesApp {
  @MainActor static func main() {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { app.run() }
  }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private var item: NSStatusItem!
  private var window: NSWindow?
  private let state = MacSettings()
  /// Keeps App Nap from throttling the connection while no window is open (idle sleep is still allowed).
  private var activity: NSObjectProtocol?

  func applicationDidFinishLaunching(_ notification: Notification) {
    activity = ProcessInfo.processInfo.beginActivity(
      options: [.userInitiatedAllowingIdleSystemSleep],
      reason: "Answering agent requests from the server")
    let d = UserDefaults.standard
    d.register(defaults: [
      "notesEnabled": true, "messagesEnabled": true, "writesEnabled": true,
      "keepNotesSyncing": true, "browserEnabled": false, "browserOpenChrome": true,
      "sshEnabled": false,
    ])
    do { try LocalSetup.importConnection() } catch { state.issue = error.localizedDescription }
    let connection = state.connection
    BrowserMonitor.shared.onChange = { [weak connection] in connection?.sendStatus() }
    RemoteShell.shared.onChange = { [weak connection] in connection?.sendStatus() }
    RemoteShell.shared.start()
    state.connection.reconnect()
    BrowserMonitor.shared.start()
    // Contacts access arrived after the first setup: ask once on launch instead of repeating setup.
    if d.bool(forKey: "setup") { Task { await ContactBook.requestAccess() } }
    NotesKeeper.shared.start()
    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    // The status item keeps the standard square width; only the glyph inside is drawn smaller.
    if let icon = NSImage(named: "MenuIcon")?.copy() as? NSImage {
      icon.size = NSSize(width: 15, height: 15)
      icon.isTemplate = true
      item.button?.image = icon
      item.button?.imageScaling = .scaleNone
    }
    item.button?.setAccessibilityLabel("Agent Utilities")
    item.button?.toolTip = "Agent Utilities"
    let menu = NSMenu()
    menu.delegate = self
    item.menu = menu
    if !d.bool(forKey: "setup") || d.string(forKey: "backupDestination") != nil { settings() }
  }

  func applicationWillTerminate(_ notification: Notification) {
    RemoteShell.shared.endAll(why: "ended: Agent Utilities quit", waiting: true)
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let shell = RemoteShell.shared
    if let summary = shell.summary {
      menu.addItem(withTitle: "SSH session open \(summary)", action: nil, keyEquivalent: "")
      menu.addItem(
        withTitle: shell.sessions.count == 1 ? "End SSH Session" : "End SSH Sessions",
        action: #selector(endSessions), keyEquivalent: ""
      ).target = self
      menu.addItem(.separator())
    }
    menu.addItem(withTitle: "Settings", action: #selector(settings), keyEquivalent: ",").target =
      self
    menu.addItem(
      withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
  }

  @objc private func endSessions() { RemoteShell.shared.endAll(why: "ended by the user") }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool
  {
    settings()
    return true
  }

  @objc private func settings() {
    if window == nil {
      let w = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 425, height: Overview.height),
        styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
      w.title = "Agent Utilities"
      w.titleVisibility = .hidden
      w.titlebarAppearsTransparent = true
      w.isReleasedWhenClosed = false
      w.isMovableByWindowBackground = true
      w.standardWindowButton(.miniaturizeButton)?.isHidden = true
      w.standardWindowButton(.zoomButton)?.isHidden = true
      let host = NSHostingView(rootView: Overview(state: state))
      // The window has a fixed size; don't let SwiftUI add the title bar inset to it.
      host.sizingOptions = []
      w.contentView = host
      // contentRect excludes the title bar, but the content runs underneath it: size the frame exactly.
      w.setFrame(NSRect(x: 0, y: 0, width: 425, height: Overview.height), display: false)
      w.center()
      window = w
    }
    NSApp.activate(ignoringOtherApps: true)
    window?.makeKeyAndOrderFront(nil)
  }
}

@MainActor
final class MacSettings: ObservableObject {
  let connection = Connection()
  @Published var issue = ""
  @Published var busy = false
  @Published var setup = UserDefaults.standard.bool(forKey: "setup")
  @Published var login = SMAppService.mainApp.status == .enabled

  func setLogin(_ enabled: Bool) {
    do {
      if enabled {
        if SMAppService.mainApp.status != .enabled { try SMAppService.mainApp.register() }
        if SMAppService.mainApp.status == .requiresApproval {
          SMAppService.openSystemSettingsLoginItems()
        }
      } else {
        try SMAppService.mainApp.unregister()
      }
    } catch { issue = error.localizedDescription }
    login = SMAppService.mainApp.status == .enabled
    connection.sendStatus()
  }

  /// Opens a Privacy & Security list. Some macOS versions stop at the Privacy & Security page while
  /// System Settings is still opening, so the link is sent again once it's up.
  private func open(_ pane: String) {
    let url = URL(
      string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?\(pane)")!
    NSWorkspace.shared.open(url)
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { NSWorkspace.shared.open(url) }
  }

  func grant() {
    guard !busy else { return }
    busy = true
    issue = ""
    Task {
      defer { busy = false }
      setLogin(true)
      do {
        let d = UserDefaults.standard
        _ = try ReadDatabase(url: Messages.url).rows("SELECT ROWID FROM message LIMIT 0")
        if let path = d.string(forKey: "backupDestination") {
          try await Task.detached { try NotesBackup.run(destination: URL(fileURLWithPath: path)) }
            .value
          d.removeObject(forKey: "backupDestination")
        }
        _ = try await Task.detached { try Notes.run("authorize") }.value
        // Optional: shows contact names instead of phone numbers in Messages results.
        await ContactBook.requestAccess()
        d.set(true, forKey: "setup")
        NotesKeeper.shared.ensureRunning()
        connection.sendStatus()
        setup = true
      } catch {
        let code = (error as? AppFailure)?.code
        let message = error.localizedDescription
        if message.contains("Full Disk Access") {
          // macOS never prompts for Full Disk Access, and the app may not be listed yet: open the list
          // and show the app in Finder so it can be dragged in.
          issue =
            "In Full Disk Access, turn on Agent Utilities. If it isn't listed, drag it in from the Finder window (or click +). Then click Grant permissions again."
          NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
          open("Privacy_AllFiles")
        } else if code == "permission_needed" {
          issue =
            "Allow Agent Utilities to control Notes in Automation, then click Grant permissions again."
          open("Privacy_Automation")
        } else {
          issue = message
        }
      }
    }
  }
}

struct Overview: View {
  static let height: CGFloat = 296
  @ObservedObject var state: MacSettings
  @State private var popover = false
  var body: some View {
    VStack(alignment: .leading, spacing: 20) {
      VStack(alignment: .leading, spacing: 7) {
        Text("Agent Utilities").font(.largeTitle.bold())
        Text(
          "Connect this Mac to your MCP server so your agents can work with Apple Notes, Messages and Chrome."
        ).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      VStack(alignment: .leading, spacing: 10) {
        Label("Find notes and organize them into folders.", systemImage: "note.text")
        Label("Create and edit notes that sync through iCloud.", systemImage: "square.and.pencil")
        Label(
          "Search conversations and attachments in Messages.",
          systemImage: "bubble.left.and.bubble.right")
      }.font(.callout).foregroundStyle(.secondary).labelStyle(BulletLabelStyle())
      // Messages use the empty space above the button, so the button never moves.
      Spacer(minLength: 0)
        .overlay(alignment: .bottom) {
          if !state.issue.isEmpty {
            Text(state.issue)
              .font(.caption).foregroundStyle(.secondary)
              .multilineTextAlignment(.center).lineLimit(3)
              .frame(maxWidth: .infinity)
              .textSelection(.enabled)
          }
        }
      HStack {
        Spacer()
        // Plain tinted text, like the Settings button on iOS.
        Button(
          state.setup ? "Settings" : (state.busy ? "Checking permissions…" : "Grant permissions")
        ) {
          if state.setup { popover.toggle() } else { state.grant() }
        }
        .buttonStyle(.plain)
        .foregroundStyle(state.busy ? AnyShapeStyle(.secondary) : AnyShapeStyle(.tint))
        .onHover { $0 ? NSCursor.pointingHand.push() : NSCursor.pop() }
        .disabled(state.busy).popover(isPresented: $popover, arrowEdge: .bottom) {
          Preferences(state: state, connection: state.connection)
        }
        Spacer()
      }
    }.padding(.horizontal, 28).padding(.top, 42).padding(.bottom, 26)
      .frame(width: 425, height: Overview.height, alignment: .top)
      // The content runs under the transparent title bar, so the window is exactly this size.
      .ignoresSafeArea()
  }
}

struct Preferences: View {
  @ObservedObject var state: MacSettings
  @ObservedObject var connection: Connection
  @AppStorage("notesEnabled") var notes = true
  @AppStorage("writesEnabled") var writes = true
  @AppStorage("messagesEnabled") var messages = true
  @AppStorage("keepNotesSyncing") var keepNotes = true
  @AppStorage("browserEnabled") var browser = false
  @AppStorage("sshEnabled") var ssh = false
  @ObservedObject var shell = RemoteShell.shared
  @ObservedObject var monitor = BrowserMonitor.shared
  @State var name = DeviceName.custom
  @State var server = UserDefaults.standard.string(forKey: "server") ?? ""
  @State var token = Credential.load()
  @State var error = ""
  /// What the rows need, so there's no empty space below them whichever are showing.
  @State private var height: CGFloat?
  var body: some View {
    Form {
      Section {
        Toggle("Read Notes", isOn: $notes)
        Toggle("Allow changes to Notes", isOn: $writes).disabled(!notes)
        Toggle(isOn: $keepNotes) {
          Text("Keep Notes syncing")
          Text("Keeps Notes open in the background so iCloud changes arrive right away.")
        }
        .disabled(!notes)
        .onChange(of: keepNotes) { _, on in if on { NotesKeeper.shared.ensureRunning() } }
        Toggle("Read Messages", isOn: $messages)
      }
      Section {
        Toggle(isOn: $browser) {
          Text("Control Chrome")
          Text("Lets agents browse in Chrome with OpenCode Browse.")
        }
        if browser {
          Picker("Profile", selection: profile) {
            ForEach(monitor.profiles) { Text($0.label).tag($0.directory) }
          }
          LabeledContent("Chrome") {
            HStack(spacing: 8) {
              Text(monitor.working ?? monitor.summary).lineLimit(1).truncationMode(.middle)
                .help(monitor.working ?? monitor.summary)
              if let step = monitor.step, monitor.working == nil {
                Button(Self.title(step)) { monitor.perform(step) }.controlSize(.small)
              }
            }
          }
          if !monitor.issue.isEmpty {
            Text(monitor.issue).font(.caption).foregroundStyle(.secondary)
              .textSelection(.enabled)
          }
        }
      }
      Section {
        Toggle(isOn: $ssh) {
          Text("Allow SSH sessions")
          Text("Lets agents run commands on this Mac for a limited time. Dangerous ones are blocked.")
        }
        if let summary = shell.summary {
          LabeledContent("Session open") {
            HStack(spacing: 8) {
              Text(summary)
              Button("End") { shell.endAll(why: "ended by the user") }.controlSize(.small)
            }
          }
        }
      }
      Section {
        TextField("Name", text: $name, prompt: Text(DeviceName.computer)).onSubmit(saveName)
        TextField("Server URL", text: $server)
        SecureField("Access token", text: $token)
        LabeledContent("Status", value: connection.status)
        Button("Save connection") {
          saveName()
          guard let normalized = ServerAddress.normalize(server), !token.isEmpty else {
            error = "Enter the server address (https://…) and access token."
            return
          }
          server = normalized
          do {
            try Credential.save(token)
            UserDefaults.standard.set(normalized, forKey: "server")
            error = ""
            connection.reconnect()
          } catch { self.error = error.localizedDescription }
        }
        if !error.isEmpty { Text(error).font(.caption) }
      }
      Section {
        Toggle("Open at login", isOn: Binding(get: { state.login }, set: { state.setLogin($0) }))
      }
    }.formStyle(.grouped)
    .modifier(MeasuredHeight(height: $height))
    .frame(width: 355, height: height ?? (browser ? 678 : 602))
    .onChange(of: [notes, writes, messages, keepNotes]) { connection.sendStatus() }
    .onChange(of: ssh) { _, on in
      if !on { shell.endAll(why: "ended: SSH sessions were turned off") }
      connection.sendStatus()
    }
    .onChange(of: browser) { Task { await monitor.refresh() } }
    .task { await monitor.refresh() }
    // Don't start with the server URL selected.
    .background(NoInitialFocus())
    .onDisappear(perform: saveName)
  }

  /// The Chrome profile agents use (the one with the extension unless picked here).
  private var profile: Binding<String> {
    Binding(
      get: { Chrome.chosen(in: monitor.profiles)?.directory ?? "" },
      set: {
        UserDefaults.standard.set($0, forKey: "browserProfile")
        Task { await monitor.refresh() }
      })
  }

  private static func title(_ step: BrowserMonitor.Step) -> String {
    switch step {
    case .install: "Install"
    case .addExtension: "Add to Chrome"
    case .enableExtension: "Turn On"
    case .pair: "Pair"
    case .openChrome: "Open Chrome"
    }
  }

  /// Stores the name agents see (empty means the computer name) and tells the server.
  private func saveName() {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    name = trimmed
    guard trimmed != DeviceName.custom else { return }
    if trimmed.isEmpty {
      UserDefaults.standard.removeObject(forKey: "deviceName")
    } else {
      UserDefaults.standard.set(trimmed, forKey: "deviceName")
    }
    connection.sendStatus()
  }
}

/// Icons in a fixed-width column so the bullet texts line up.
struct BulletLabelStyle: LabelStyle {
  func makeBody(configuration: Configuration) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      configuration.icon.frame(width: 20)
      configuration.title
    }
  }
}

/// Reports the height of a form's content (macOS 15 and later).
private struct MeasuredHeight: ViewModifier {
  @Binding var height: CGFloat?
  func body(content: Content) -> some View {
    if #available(macOS 15, *) {
      content.onScrollGeometryChange(for: CGFloat.self, of: \.contentSize.height) { _, new in
        if new > 100 { height = new }
      }
    } else {
      content
    }
  }
}

/// Clears the first responder AppKit picks when the popover's window appears.
struct NoInitialFocus: NSViewRepresentable {
  func makeNSView(context: Context) -> NSView { Probe() }
  func updateNSView(_ view: NSView, context: Context) {}

  final class Probe: NSView {
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      for delay in [0.0, 0.1] {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
          self?.window?.makeFirstResponder(nil)
        }
      }
    }
  }
}

/// iCloud Notes only syncs on a Mac while the Notes app is running, so agents could read stale notes.
/// Keeps Notes open, hidden, at launch, after wake and every 10 minutes (Settings → Keep Notes syncing).
@MainActor
final class NotesKeeper {
  static let shared = NotesKeeper()
  private var timer: Timer?

  func start() {
    ensureRunning()
    timer = Timer.scheduledTimer(withTimeInterval: 600, repeats: true) { _ in
      Task { @MainActor in NotesKeeper.shared.ensureRunning() }
    }
    NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
    ) { _ in Task { @MainActor in NotesKeeper.shared.ensureRunning() } }
  }

  func ensureRunning() {
    let d = UserDefaults.standard
    guard d.bool(forKey: "setup"), d.bool(forKey: "notesEnabled"),
      d.bool(forKey: "keepNotesSyncing"),
      NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Notes").isEmpty,
      let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Notes")
    else { return }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = false
    configuration.hides = true
    configuration.addsToRecentItems = false
    NSWorkspace.shared.openApplication(at: url, configuration: configuration)
  }
}
