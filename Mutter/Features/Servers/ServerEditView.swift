import SwiftUI
import MumbleClient

struct ServerEditView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    private let original: SavedServer?
    @State private var name: String
    @State private var host: String
    @State private var port: String
    @State private var username: String
    @State private var password: String = ""
    @State private var tokens: String
    @State private var identityID: UUID?
    @State private var isFavorite: Bool
    @State private var accentIndex: Int
    @State private var saveError: String?

    init(server: SavedServer?, prefillHost: String? = nil, prefillPort: UInt16? = nil, prefillName: String? = nil) {
        original = server
        _name = State(initialValue: server?.name ?? prefillName ?? "")
        _host = State(initialValue: server?.host ?? prefillHost ?? "")
        _port = State(initialValue: String(server?.port ?? prefillPort ?? 64738))
        _username = State(initialValue: server?.username ?? "")
        _tokens = State(initialValue: server?.tokens.joined(separator: ", ") ?? "")
        _identityID = State(initialValue: server?.identityID)
        _isFavorite = State(initialValue: server?.isFavorite ?? true)
        let colorCount = Theme.avatarColorCount
        _accentIndex = State(initialValue: ((server?.accentIndex ?? Int.random(in: 0..<colorCount)) % colorCount + colorCount) % colorCount)
    }

    private var isValid: Bool {
        !host.trimmingCharacters(in: .whitespaces).isEmpty && (UInt16(port) ?? 0) > 0
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledTextField(label: "Name", placeholder: "Optional", text: $name)
                    LabeledTextField(label: "Address", placeholder: "mumble.example.com", text: $host)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    LabeledTextField(label: "Port", placeholder: "64738", text: $port)
                        .keyboardType(.numberPad)
                } header: { SectionLabel(text: "Server") }
                .themedRows()

                Section {
                    LabeledTextField(label: "Username", placeholder: "Uses your default", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Password (optional)", text: $password)
                    Picker("Certificate", selection: $identityID) {
                        Text("Default").tag(UUID?.none)
                        ForEach(model.identities) { identity in
                            Text(identity.name).tag(UUID?.some(identity.id))
                        }
                    }
                } header: { SectionLabel(text: "You") } footer: {
                    Text("A certificate lets servers recognise you across sessions. Manage them in Settings.")
                }
                .themedRows()

                Section {
                    TextField("Access tokens, comma separated", text: $tokens)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: { SectionLabel(text: "Access") } footer: {
                    Text("Tokens unlock channels that are restricted by the server admin.")
                }
                .themedRows()

                Section {
                    Toggle("Favourite", isOn: $isFavorite)
                    HStack {
                        Text("Colour")
                        Spacer()
                        ForEach(Theme.palette.indices, id: \.self) { index in
                            Button { accentIndex = index } label: {
                                Circle()
                                    .fill(Theme.color(index: index))
                                    .frame(width: 24, height: 24)
                                    .padding(3)
                                    .overlay(Circle().strokeBorder(Theme.ink, lineWidth: accentIndex == index ? 2 : 0))
                                    .frame(width: 34, height: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Colour \(index + 1)")
                            .accessibilityAddTraits(accentIndex == index ? .isSelected : [])
                        }
                    }
                }
                .themedRows()

                if original != nil {
                    Section {
                        Button(role: .destructive) {
                            if let original, !model.servers.remove(original) { showSaveError(); return }
                            dismiss()
                        } label: { Text("Remove server") }
                    }
                    .themedRows()
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .themedList()
            .navigationTitle(original == nil ? "Add server" : "Edit server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Menu {
                        Button("Save") { save(connect: false) }
                        Button("Save & connect") { save(connect: true) }
                    } label: {
                        Text("Save").bold()
                    } primaryAction: {
                        save(connect: false)
                    }
                    .disabled(!isValid)
                }
            }
            .onAppear {
                if let original { password = model.servers.password(for: original) ?? "" }
                if username.isEmpty { username = model.settings.defaultUsername }
            }
            .alert("Couldn't save server", isPresented: Binding(get: { saveError != nil }, set: { if !$0 { saveError = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(saveError ?? "Please try again.") }
        }
    }

    private func save(connect: Bool) {
        var server = original ?? SavedServer(name: "", host: "", username: "")
        server.name = name.trimmingCharacters(in: .whitespaces)
        server.host = host.trimmingCharacters(in: .whitespaces)
        server.port = UInt16(port) ?? 64738
        server.username = username.trimmingCharacters(in: .whitespaces)
        server.tokens = tokens.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        server.identityID = identityID
        server.isFavorite = isFavorite
        server.accentIndex = accentIndex
        if let original, original.host != server.host || original.port != server.port {
            server.certificateFingerprint = nil
        }
        guard model.servers.save(server, password: password) else { showSaveError(); return }
        dismiss()
        if connect { model.connect(server) }
    }

    private func showSaveError() {
        saveError = model.servers.storageError
        model.servers.storageError = nil
    }
}
