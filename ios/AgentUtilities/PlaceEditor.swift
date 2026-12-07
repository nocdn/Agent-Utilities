import MapKit
import SwiftUI

/// Adds or edits a saved place: a name, a point (current location or an address search) and a radius.
struct PlaceEditor: View {
    @Environment(\.dismiss) private var dismiss
    @State private var place: SavedPlace
    @State private var hasLocation: Bool
    @State private var address = ""
    @State private var detail: String?
    @State private var busy = false
    @State private var confirmDelete = false
    @State private var camera: MapCameraPosition
    private let isNew: Bool

    init(place: SavedPlace?) {
        let start = place ?? SavedPlace(id: UUID().uuidString, name: "", latitude: 0, longitude: 0, radius: 150)
        _place = State(initialValue: start)
        _hasLocation = State(initialValue: place != nil)
        _camera = State(initialValue: place.map { Self.camera(for: $0) } ?? .automatic)
        isNew = place == nil
    }

    private static func camera(for place: SavedPlace) -> MapCameraPosition {
        let span = max(place.radius * 5, 600)
        return .region(MKCoordinateRegion(center: place.coordinate, latitudinalMeters: span, longitudinalMeters: span))
    }

    private var trimmedName: String { place.name.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name, e.g. Home", text: $place.name)
                        .textInputAutocapitalization(.words)
                } footer: {
                    Text("Agents refer to the place by this name, e.g. \"when I get home\".")
                }

                Section {
                    if hasLocation {
                        Map(position: $camera, interactionModes: []) {
                            MapCircle(center: place.coordinate, radius: place.radius)
                                .foregroundStyle(.tint.opacity(0.2))
                                .stroke(.tint, lineWidth: 2)
                            Marker(trimmedName.isEmpty ? "Place" : trimmedName, coordinate: place.coordinate)
                        }
                        .frame(height: 180)
                        .listRowInsets(EdgeInsets())
                    }

                    Button {
                        useCurrentLocation()
                    } label: {
                        HStack {
                            Label("Use Current Location", systemImage: "location.fill")
                            Spacer()
                            if busy { ProgressView() }
                        }
                    }
                    .disabled(busy)

                    HStack {
                        TextField("Or search for an address", text: $address)
                            .textContentType(.fullStreetAddress)
                            .submitLabel(.search)
                            .onSubmit(search)
                        Button("Find", action: search)
                            .disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
                    }

                    Picker("Radius", selection: $place.radius) {
                        ForEach(Array(Set(PlacesStore.radii + [place.radius])).sorted(), id: \.self) { radius in
                            Text("\(Int(radius)) m").tag(radius)
                        }
                    }
                } header: {
                    Text("Location")
                } footer: {
                    Text(detail ?? "Arriving or leaving counts when you cross this circle. 150 m suits a house; use more for a large site.")
                }

                if isNew == false {
                    Section {
                        Button(role: .destructive) {
                            confirmDelete = true
                        } label: {
                            Label("Delete Place", systemImage: "trash")
                        }
                        .confirmationDialog("Delete \(trimmedName)?", isPresented: $confirmDelete, titleVisibility: .visible) {
                            Button("Delete Place", role: .destructive) {
                                PlacesStore.shared.remove(id: place.id)
                                dismiss()
                            }
                        } message: {
                            Text("Agents' triggers for this place stop firing.")
                        }
                    }
                }
            }
            .navigationTitle(isNew ? "New Place" : trimmedName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        place.name = trimmedName
                        PlacesStore.shared.save(place)
                        dismiss()
                    }
                    .disabled(trimmedName.isEmpty || hasLocation == false || busy)
                }
            }
            .onChange(of: place.radius) { _, _ in
                if hasLocation { camera = Self.camera(for: place) }
            }
        }
    }

    private func set(_ coordinate: CLLocationCoordinate2D) {
        place.latitude = coordinate.latitude
        place.longitude = coordinate.longitude
        hasLocation = true
        camera = Self.camera(for: place)
    }

    private func useCurrentLocation() {
        busy = true
        Task {
            defer { busy = false }
            do {
                let location = try await LocationService.shared.freshLocation(timeout: 12)
                set(location.coordinate)
                let found = await LocationService.shared.address(for: location)
                detail = "\(found?.short ?? found?.full ?? "Your current location"), accurate to about \(Int(location.horizontalAccuracy)) m."
            } catch {
                detail = error.localizedDescription
            }
        }
    }

    private func search() {
        let query = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.isEmpty == false else { return }
        busy = true
        Task {
            defer { busy = false }
            guard let request = MKGeocodingRequest(addressString: query),
                  let item = try? await request.mapItems.first else {
                detail = "Couldn't find \"\(query)\". Try a fuller address."
                return
            }
            set(item.location.coordinate)
            detail = item.address?.fullAddress ?? item.name ?? query
            if trimmedName.isEmpty, let name = item.name { place.name = name }
        }
    }
}
