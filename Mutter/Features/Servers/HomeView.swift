import SwiftUI
import Network
import MumbleClient

struct HomeView: View {
    @Environment(AppModel.self) private var model
    @State private var showingAdd = false
    @State private var showingQuickConnect = false
    @State private var showingBrowser = false
    @State private var showingSettings = false
    @State private var editing: SavedServer?
    @State private var lanServers: [LANServer] = []
    @State private var lanBrowser = LANBrowser()

    private var activeSessionStatus: String {
        if model.session.isConnected { return "Connected · tap to return" }
        if model.isShowingLostSession { return "Connection lost · tap to return" }
        return "Reconnecting…"
    }

    var body: some View {
        NavigationStack {
            List {
                if model.activeServer != nil && (model.session.state.isActive || model.isShowingLostSession) {
                    Section {
                        Button { model.isSessionMinimized = false } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "waveform")
                                    .foregroundStyle(Theme.accent)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(model.activeServer?.displayName ?? "Connected")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Theme.ink)
                                    Text(activeSessionStatus)
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                                Spacer()
                                Image(systemName: "chevron.right").font(.caption).foregroundStyle(Theme.muted)
                            }
                        }
                        .listRowBackground(Theme.accent.opacity(0.12))
                    }
                    .themedRows()
                }

                if let error = model.session.lastError, model.session.state == .disconnected {
                    Section {
                        Label(error.errorDescription ?? "Connection failed", systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(Theme.danger)
                            .font(.subheadline)
                    }
                    .themedRows()
                }

                if model.servers.servers.isEmpty {
                    Section {
                        EmptyState(
                            symbol: "waveform.and.person.filled",
                            title: "No servers yet",
                            message: "Add a Mumble server you know, or browse the public directory."
                        )
                        HStack {
                            Button { showingAdd = true } label: { Label("Add server", systemImage: "plus") }
                                .buttonStyle(ThemePrimaryButtonStyle())
                            Button { showingBrowser = true } label: { Label("Browse", systemImage: "globe") }
                                .buttonStyle(.bordered)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .listRowBackground(Color.clear)
                }

                if !model.servers.favorites.isEmpty {
                    Section {
                        ForEach(model.servers.favorites) { server in
                            serverRow(server)
                        }
                    } header: { SectionLabel(text: "Favourites") }
                    .themedRows()
                }

                if !model.servers.recents.isEmpty {
                    Section {
                        ForEach(model.servers.recents) { server in
                            serverRow(server)
                        }
                    } header: { SectionLabel(text: "Recent") }
                    .themedRows()
                }

                if !lanServers.isEmpty {
                    Section {
                        ForEach(lanServers) { lan in
                            Button {
                                guard let endpoint = lan.endpoint else { return }
                                model.quickConnect(host: endpoint.host, port: endpoint.port, username: model.settings.defaultUsername)
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "wifi")
                                        .frame(width: 40, height: 40)
                                        .background(Theme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10))
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(lan.name).font(.display(17)).foregroundStyle(Theme.ink)
                                        Text(lan.endpoint?.displayString ?? "Resolving…").font(.caption).foregroundStyle(Theme.muted)
                                    }
                                    Spacer()
                                }
                            }
                            .disabled(lan.endpoint == nil)
                        }
                    } header: { SectionLabel(text: "On this network") }
                    .themedRows()
                }
            }
            .listStyle(.insetGrouped)
            .themedList()
            .navigationTitle("Mutter")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { showingSettings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button { showingBrowser = true } label: { Image(systemName: "globe") }
                        .accessibilityLabel("Public servers")
                    Menu {
                        Button { showingAdd = true } label: { Label("Add server", systemImage: "plus") }
                        Button { showingQuickConnect = true } label: { Label("Quick connect", systemImage: "bolt") }
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("Add")
                }
            }
            .refreshable { await model.servers.refreshStatus() }
            .task(id: model.servers.servers.map(\.endpoint)) {
                await model.servers.refreshStatus()
            }
            .onAppear {
                lanBrowser.onUpdate = { lanServers = $0 }
                lanBrowser.start()
            }
            .onDisappear { lanBrowser.stop() }
            .sheet(isPresented: $showingAdd) { ServerEditView(server: nil) }
            .sheet(isPresented: $showingQuickConnect) { QuickConnectSheet() }
            .sheet(isPresented: $showingBrowser) { PublicServersView() }
            .sheet(isPresented: $showingSettings) { SettingsView() }
            .sheet(item: $editing) { ServerEditView(server: $0) }
        }
    }

    @ViewBuilder
    private func serverRow(_ server: SavedServer) -> some View {
        let status = model.servers.status[server.id]
        let unreachable = model.servers.unreachable.contains(server.id)
        Button {
            model.connect(server)
        } label: {
            HStack(spacing: 12) {
                Avatar(name: server.displayName, size: 44, color: Theme.color(index: server.accentIndex), rounded: true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(server.displayName)
                        .font(.display(18))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                    Text(server.username.isEmpty ? server.endpoint.displayString : "\(server.endpoint.displayString) · \(server.username)")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Spacer(minLength: 8)
                if let status {
                    VStack(alignment: .trailing, spacing: 4) {
                        Spacer(minLength: 0)
                        Pill(text: "\(status.users)/\(status.maxUsers)", symbol: "person.2.fill", color: status.users > 0 ? Theme.speaking : Theme.muted)
                        HStack(spacing: 4) {
                            StatusDot(color: Theme.latencyColor(status.latencyMs))
                            Text("\(Int(status.latencyMs)) ms").font(.caption2).foregroundStyle(Theme.muted)
                        }
                    }
                } else if unreachable {
                    Pill(text: "Offline", symbol: "bolt.slash", color: Theme.muted)
                } else {
                    ProgressView().controlSize(.small)
                }
            }
            .padding(.vertical, 4)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) { model.servers.remove(server) } label: { Label("Delete", systemImage: "trash") }
            Button { editing = server } label: { Label("Edit", systemImage: "pencil") }.tint(Theme.accent)
        }
        .swipeActions(edge: .leading) {
            Button {
                var updated = server
                updated.isFavorite.toggle()
                model.servers.upsert(updated)
            } label: {
                Label(server.isFavorite ? "Unfavourite" : "Favourite", systemImage: server.isFavorite ? "star.slash" : "star")
            }
            .tint(Theme.warning)
        }
        .contextMenu {
            Button { editing = server } label: { Label("Edit", systemImage: "pencil") }
            Button(role: .destructive) { model.servers.remove(server) } label: { Label("Delete", systemImage: "trash") }
        }
    }
}

struct QuickConnectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var username = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("host or host:port", text: $address)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    LabeledTextField(label: "Username", placeholder: "Uses your default", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } footer: {
                    if hasInvalidAddress {
                        Text("Check the address. Use host, host:port or [IPv6]:port.")
                            .foregroundStyle(Theme.danger)
                    } else {
                        Text("Connects without adding a favourite. The server shows up under Recent, where you can swipe to favourite or delete it.")
                    }
                }
                .themedRows()
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Quick connect")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Connect") {
                        guard let endpoint = Self.parseAddress(address) else { return }
                        model.quickConnect(host: endpoint.host, port: endpoint.port, username: username)
                        dismiss()
                    }
                    .disabled(Self.parseAddress(address) == nil)
                }
            }
            .onAppear { username = model.settings.defaultUsername }
        }
        .presentationDetents([.medium])
    }

    private var hasInvalidAddress: Bool {
        !address.trimmingCharacters(in: .whitespaces).isEmpty && Self.parseAddress(address) == nil
    }

    static func parseAddress(_ address: String) -> (host: String, port: UInt16)? {
        let defaultPort: UInt16 = 64738
        let trimmed = address.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("[") {
            guard let closingBracket = trimmed.firstIndex(of: "]") else { return nil }
            let host = String(trimmed[trimmed.index(after: trimmed.startIndex)..<closingBracket])
            let remainder = trimmed[trimmed.index(after: closingBracket)...]
            guard IPv6Address(host) != nil else { return nil }
            if remainder.isEmpty { return (host, defaultPort) }
            guard remainder.hasPrefix(":"), let port = UInt16(remainder.dropFirst()), port > 0 else { return nil }
            return (host, port)
        }
        guard !trimmed.contains(where: \.isWhitespace) else { return nil }
        let colonCount = trimmed.filter { $0 == ":" }.count
        if colonCount > 1 {
            return IPv6Address(trimmed) != nil ? (trimmed, defaultPort) : nil
        }
        if colonCount == 1, let separator = trimmed.firstIndex(of: ":") {
            let host = String(trimmed[..<separator])
            guard !host.isEmpty, let port = UInt16(trimmed[trimmed.index(after: separator)...]), port > 0 else { return nil }
            return (host, port)
        }
        return (trimmed, defaultPort)
    }
}
