import Contacts
import Foundation

/// Turns Messages handles (phone numbers and email addresses) into contact names.
final class ContactBook: @unchecked Sendable {
  static let shared = ContactBook()
  private let lock = NSLock()
  private var names: [String: String] = [:]
  private var loadedAt = Date.distantPast

  static var isAuthorized: Bool {
    switch CNContactStore.authorizationStatus(for: .contacts) {
    case .denied, .restricted, .notDetermined: return false
    default: return true
    }
  }

  static func requestAccess() async {
    guard CNContactStore.authorizationStatus(for: .contacts) == .notDetermined else { return }
    _ = try? await CNContactStore().requestAccess(for: .contacts)
  }

  /// Phone numbers compare by their last nine digits, so "+44 7700 900123" matches "07700900123".
  static func key(_ handle: String) -> String {
    let trimmed = handle.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.contains("@") { return trimmed.lowercased() }
    let digits = trimmed.filter { $0.isASCII && $0.isNumber }
    if digits.count >= 9 { return String(digits.suffix(9)) }
    return digits.isEmpty ? trimmed.lowercased() : digits
  }

  private func load() {
    guard Self.isAuthorized, loadedAt.timeIntervalSinceNow < -300 else { return }
    var map: [String: String] = [:]
    let keys: [CNKeyDescriptor] = [
      CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
      CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor,
      CNContactOrganizationNameKey as CNKeyDescriptor,
    ]
    try? CNContactStore().enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) {
      contact, _ in
      var name = CNContactFormatter.string(from: contact, style: .fullName) ?? ""
      if name.isEmpty { name = contact.organizationName }
      guard !name.isEmpty else { return }
      for phone in contact.phoneNumbers { map[Self.key(phone.value.stringValue)] = name }
      for email in contact.emailAddresses { map[Self.key(email.value as String)] = name }
    }
    names = map
    loadedAt = Date()
  }

  func name(_ handle: String?) -> String? {
    guard let handle, !handle.isEmpty else { return nil }
    return lock.withLock {
      load()
      return names[Self.key(handle)]
    }
  }

  /// Whether a handle belongs to the person or number described by `query` (a name, phone or email).
  func handle(_ handle: String, matches query: String) -> Bool {
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return false }
    if handle.range(of: query, options: [.caseInsensitive]) != nil { return true }
    let digits = query.filter { $0.isASCII && $0.isNumber }
    if digits.count >= 6, digits.count * 2 >= query.filter({ !$0.isWhitespace }).count,
      Self.key(handle) == Self.key(query) || handle.filter({ $0.isNumber }).contains(digits)
    {
      return true
    }
    guard let name = name(handle) else { return false }
    return name.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) != nil
  }
}
