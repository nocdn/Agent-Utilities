import Foundation
import OSAKit

typealias Object = [String: Any]

struct AppFailure: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

enum Notes {
  static let commands = [
    "list_note_folders", "list_notes", "search_notes", "get_note", "create_note", "update_note",
    "move_note", "delete_note", "create_note_folder", "rename_note_folder", "delete_note_folder",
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
      throw AppFailure(error[OSAScriptErrorMessageKey] as? String ?? "Notes automation failed.")
    }
    guard let data = result?.stringValue?.data(using: .utf8),
      let json = try JSONSerialization.jsonObject(with: data) as? Object
    else {
      throw AppFailure("Notes returned an unreadable response.")
    }
    return json
  }
}
