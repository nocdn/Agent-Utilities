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
final class AppDelegate: NSObject, NSApplicationDelegate {
  private var item: NSStatusItem!
  private var window: NSWindow?
  private let state = MacSettings()

  func applicationDidFinishLaunching(_ notification: Notification) {
    let d = UserDefaults.standard
    d.register(defaults: ["notesEnabled": true, "messagesEnabled": true, "writesEnabled": true])
    do { try LocalSetup.importConnection() } catch { state.issue = error.localizedDescription }
    state.connection.reconnect()
    // Contacts access arrived after the first setup: ask once on launch instead of repeating setup.
    if d.bool(forKey: "setup") { Task { await ContactBook.requestAccess() } }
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
    menu.addItem(withTitle: "Settings", action: #selector(settings), keyEquivalent: ",").target =
      self
    menu.addItem(
      withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    item.menu = menu
    if !d.bool(forKey: "setup") || d.string(forKey: "backupDestination") != nil { settings() }
  }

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
      w.contentView = NSHostingView(rootView: Overview(state: state))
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
        setup = true
      } catch {
        issue = error.localizedDescription
        if issue.contains("Full Disk Access") {
          NSWorkspace.shared.open(
            URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!
          )
        }
      }
    }
  }
}

struct Overview: View {
  static let height: CGFloat = 318
  @ObservedObject var state: MacSettings
  @State private var popover = false
  var body: some View {
    VStack(alignment: .leading, spacing: 20) {
      VStack(alignment: .leading, spacing: 7) {
        Text("Agent Utilities").font(.largeTitle.bold())
        Text(
          "Connect this Mac to your MCP server so your agents can work with Apple Notes and Messages."
        ).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      VStack(alignment: .leading, spacing: 10) {
        Label("Find notes and organize them into folders.", systemImage: "note.text")
        Label("Create and edit notes that sync through iCloud.", systemImage: "square.and.pencil")
        Label(
          "Search conversations and attachments in Messages.",
          systemImage: "bubble.left.and.bubble.right")
      }.font(.callout).foregroundStyle(.secondary)
      Spacer(minLength: 0)
      if !state.issue.isEmpty {
        Text(state.issue).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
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
    }.padding(.horizontal, 28).padding(.top, 34).padding(.bottom, 24)
      .frame(width: 425, height: Overview.height, alignment: .top)
  }
}

struct Preferences: View {
  @ObservedObject var state: MacSettings
  @ObservedObject var connection: Connection
  @AppStorage("notesEnabled") var notes = true
  @AppStorage("writesEnabled") var writes = true
  @AppStorage("messagesEnabled") var messages = true
  @State var server = UserDefaults.standard.string(forKey: "server") ?? ""
  @State var token = Credential.load()
  @State var error = ""
  var body: some View {
    Form {
      Section {
        Toggle("Read Notes", isOn: $notes)
        Toggle("Allow changes to Notes", isOn: $writes).disabled(!notes)
        Toggle("Read Messages", isOn: $messages)
      }
      Section {
        TextField("Server URL", text: $server)
        SecureField("Access token", text: $token)
        LabeledContent("Status", value: connection.status)
        Button("Save connection") {
          guard URLComponents(string: server)?.scheme == "https",
            URLComponents(string: server)?.host != nil, !token.isEmpty
          else {
            error = "Enter an HTTPS URL and access token."
            return
          }
          do {
            try Credential.save(token)
            UserDefaults.standard.set(server, forKey: "server")
            error = ""
            connection.reconnect()
          } catch { self.error = error.localizedDescription }
        }
        if !error.isEmpty { Text(error).font(.caption) }
      }
      Section {
        Toggle("Open at login", isOn: Binding(get: { state.login }, set: { state.setLogin($0) }))
      }
    }.formStyle(.grouped).frame(width: 355, height: 340)
  }
}
