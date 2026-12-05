import Foundation
import Security

enum Credential {
  private static var query: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "bartoszbak.org.agent-utilities.mac",
      kSecAttrAccount as String: "server",
    ]
  }
  static func load() -> String {
    var q = query
    q[kSecReturnData as String] = true
    var item: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data
    else { return "" }
    return String(decoding: data, as: UTF8.self)
  }
  static func save(_ token: String) throws {
    let data = Data(token.utf8)
    var status = SecItemUpdate(
      query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if status == errSecItemNotFound {
      var q = query
      q[kSecValueData as String] = data
      q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      status = SecItemAdd(q as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw AppFailure("Keychain could not save the access token (\(status)).")
    }
  }
}

enum LocalSetup {
  static let support = FileManager.default.urls(
    for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent(
      "Agent Utilities")

  /// Local installation hand-off. The installer creates this file owner-readable only.
  static func importConnection() throws {
    let url = support.appendingPathComponent("connection.json")
    guard FileManager.default.fileExists(atPath: url.path) else { return }
    let data = try Data(contentsOf: url)
    guard let input = try JSONSerialization.jsonObject(with: data) as? [String: String],
      let token = input["token"], let server = input["server"]
    else {
      throw AppFailure("Invalid connection.json.")
    }
    try Credential.save(token)
    UserDefaults.standard.set(server, forKey: "server")
    try FileManager.default.removeItem(at: url)
  }
}
