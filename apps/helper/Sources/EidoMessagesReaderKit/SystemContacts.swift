import Contacts
import Foundation

/// Contacts on the Mac. It reads names, phone numbers and email addresses, and no other field.
public struct SystemContacts: ContactsSource {
  public init() {}

  public func access() -> ContactsAccess {
    switch CNContactStore.authorizationStatus(for: .contacts) {
    case .authorized: return .granted
    case .notDetermined: return .notAsked
    default: return .denied
    }
  }

  public func requestAccess(done: @escaping @Sendable () -> Void) {
    // The store lives until the owner answers.
    let store = CNContactStore()
    store.requestAccess(for: .contacts) { _, _ in
      withExtendedLifetime(store) { done() }
    }
  }

  public func cards() throws -> [ContactCard] {
    let keys =
      [
        CNContactGivenNameKey, CNContactFamilyNameKey, CNContactNicknameKey,
        CNContactOrganizationNameKey, CNContactPhoneNumbersKey, CNContactEmailAddressesKey,
      ] as [CNKeyDescriptor]
    let request = CNContactFetchRequest(keysToFetch: keys)
    var cards: [ContactCard] = []
    try CNContactStore().enumerateContacts(with: request) { contact, _ in
      cards.append(
        ContactCard(
          name: ContactCard.name(
            given: contact.givenName, family: contact.familyName, nickname: contact.nickname,
            organization: contact.organizationName),
          phones: contact.phoneNumbers.map { $0.value.stringValue },
          emails: contact.emailAddresses.map { $0.value as String }))
    }
    return cards
  }

  public func observeChanges(_ changed: @escaping @Sendable () -> Void) {
    // The reader observes for its whole life, so the token is not kept.
    _ = NotificationCenter.default.addObserver(
      forName: .CNContactStoreDidChange, object: nil, queue: nil
    ) { _ in changed() }
  }
}
