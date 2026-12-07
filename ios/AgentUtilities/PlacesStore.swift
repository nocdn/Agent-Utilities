import CoreLocation
import Foundation

/// A place the owner saved (Home, Work…). The phone keeps a geofence on each and tells the server when it
/// arrives or leaves; agents build place triggers and location reminders on them.
struct SavedPlace: Codable, Identifiable, Equatable {
    var id: String
    var name: String
    var latitude: Double
    var longitude: Double
    /// Geofence radius in metres.
    var radius: Double

    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }

    /// What hello reports to the server.
    var dictionary: [String: Any] {
        ["id": id, "name": name, "latitude": latitude, "longitude": longitude, "radius": radius]
    }
}

@MainActor
final class PlacesStore: ObservableObject {
    static let shared = PlacesStore()
    /// iOS allows an app 20 geofences: the saved places, the moving geofence, and the found locations.
    static let maxPlaces = 14
    static let maxFound = 5
    static let radii: [Double] = [100, 150, 250, 500]

    @Published private(set) var places: [SavedPlace]
    /// Locations agents looked up (find_location) and armed a place trigger at, e.g. a station. The server owns
    /// the list and sends it in every welcome; the phone watches each until no trigger needs it.
    @Published private(set) var found: [SavedPlace]

    private init() {
        if let data = AppSettings.defaults.data(forKey: SettingsKey.savedPlaces),
           let saved = try? JSONDecoder().decode([SavedPlace].self, from: data) {
            places = saved
        } else {
            places = []
        }
        if let data = AppSettings.defaults.data(forKey: SettingsKey.foundPlaces),
           let saved = try? JSONDecoder().decode([SavedPlace].self, from: data) {
            found = saved
        } else {
            found = []
        }
    }

    /// The found locations the server says to watch. Only a change touches the geofences.
    func setFound(_ raw: [[String: Any]]) {
        let list = raw.prefix(Self.maxFound).compactMap { item -> SavedPlace? in
            guard let id = item["id"] as? String, id.isEmpty == false,
                  let latitude = (item["latitude"] as? NSNumber)?.doubleValue,
                  let longitude = (item["longitude"] as? NSNumber)?.doubleValue,
                  CLLocationCoordinate2DIsValid(CLLocationCoordinate2D(latitude: latitude, longitude: longitude)) else { return nil }
            let radius = (item["radius"] as? NSNumber)?.doubleValue ?? 200
            return SavedPlace(id: id, name: item["name"] as? String ?? "", latitude: latitude, longitude: longitude, radius: radius)
        }
        guard list != found else { return }
        found = list
        if let data = try? JSONEncoder().encode(list) {
            AppSettings.defaults.set(data, forKey: SettingsKey.foundPlaces)
        }
        DiagnosticsLog.log("places: \(list.count) found location(s) to watch for agents")
        LocationService.shared.applyMode()
        Task { await AgentConnection.shared.sendStatus() }
    }

    /// A saved place or a found location, by id.
    func place(id: String) -> SavedPlace? {
        places.first { $0.id == id } ?? found.first { $0.id == id }
    }

    func save(_ place: SavedPlace) {
        if let index = places.firstIndex(where: { $0.id == place.id }) {
            places[index] = place
            changed("changed \(place.id.prefix(8))")
        } else {
            places.append(place)
            changed("added \(place.id.prefix(8))")
        }
    }

    func remove(at offsets: IndexSet) {
        places.remove(atOffsets: offsets)
        changed("removed one")
    }

    func remove(id: String) {
        places.removeAll { $0.id == id }
        changed("removed \(id.prefix(8))")
    }

    private func changed(_ what: String) {
        if let data = try? JSONEncoder().encode(places) {
            AppSettings.defaults.set(data, forKey: SettingsKey.savedPlaces)
        }
        DiagnosticsLog.log("places: \(what), \(places.count) saved")
        LocationService.shared.applyMode()
        Task { await AgentConnection.shared.sendStatus() }
    }

    #if DEBUG
    /// Seeds places for testing in the simulator: `-AUPlaces "Home=51.5007,-0.1246,150;Work=51.5155,-0.1419,200"`.
    func applyLaunchArguments() {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-AUPlaces"), arguments.indices.contains(index + 1) else { return }
        var seeded: [SavedPlace] = []
        for entry in arguments[index + 1].split(separator: ";") {
            let parts = entry.split(separator: "=", maxSplits: 1).map(String.init)
            let numbers = parts.count == 2 ? parts[1].split(separator: ",").compactMap { Double($0) } : []
            guard numbers.count >= 2 else { continue }
            let id = "test-" + parts[0].lowercased().filter { $0.isLetter || $0.isNumber }
            seeded.append(SavedPlace(id: id, name: parts[0], latitude: numbers[0], longitude: numbers[1], radius: numbers.count > 2 ? numbers[2] : 150))
        }
        places = seeded
        changed("seeded from launch arguments")
    }
    #endif
}
