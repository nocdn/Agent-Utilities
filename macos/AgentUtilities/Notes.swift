import Foundation
import OSAKit

typealias Object = [String: Any]

/// An error for the agent: `code` is one of the codes the server documents (permission_needed,
/// feature_disabled, not_found, invalid, conflict, failed).
struct AppFailure: LocalizedError {
  let message: String
  let code: String
  init(_ message: String, code: String = "failed") {
    self.message = message
    self.code = code
  }
  var errorDescription: String? { message }
}

enum Notes {
  static let commands = [
    "list_note_folders", "list_notes", "search_notes", "get_note", "create_note", "update_note",
    "move_note", "delete_note", "create_note_folder", "rename_note_folder", "delete_note_folder",
    "show_note",
  ]
  static let writes = Set([
    "create_note", "update_note", "move_note", "delete_note", "create_note_folder",
    "rename_note_folder", "delete_note_folder",
  ])

  static func run(_ command: String, _ params: Object = [:]) throws -> Object {
    guard let url = Bundle.main.url(forResource: "Notes", withExtension: "js") else {
      throw AppFailure("Missing Notes script.")
    }
    let source = try String(contentsOf: url, encoding: .utf8)
    let args = try JSONSerialization.data(withJSONObject: [command, params])
    // Remote values enter the interpreter only as JSON data.
    let encoded = args.base64EncodedString()
    let invoke = """
      ObjC.import("Foundation");
      const input = $.NSData.alloc.initWithBase64EncodedStringOptions("\(encoded)", 0);
      const args = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)));
      JSON.stringify(notesCommand(args[0], args[1]));
      """
    let script = OSAScript(
      source: source + "\n" + invoke, language: OSALanguage(forName: "JavaScript"))
    var error: NSDictionary?
    let result = script.executeAndReturnError(&error)
    if let error {
      let message = error[OSAScriptErrorMessageKey] as? String ?? "Notes automation failed."
      let number = error[OSAScriptErrorNumberKey] as? Int
      if number == -1743 || message.contains("Not authorized to send Apple events") {
        throw AppFailure(
          "Agent Utilities on the Mac isn't allowed to control Notes. Ask the user to allow it in System Settings → Privacy & Security → Automation.",
          code: "permission_needed")
      }
      // Notes.js throws "code: message" for errors the agent should see as-is.
      let pattern = #/^(?:Error: )*(not_found|invalid|conflict|unknown_command): ([\s\S]*)$/#
      if let match = message.firstMatch(of: pattern) {
        throw AppFailure(String(match.2), code: String(match.1))
      }
      throw AppFailure(message.replacingOccurrences(of: "Error: ", with: ""))
    }
    guard let data = result?.stringValue?.data(using: .utf8),
      let json = try JSONSerialization.jsonObject(with: data) as? Object
    else {
      throw AppFailure("Notes returned an unreadable response.")
    }
    return json
  }
}
