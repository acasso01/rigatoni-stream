import SwiftUI

struct LibrarySyncSettings: View {
    @EnvironmentObject private var model: AppModel
    @AppStorage("ant-library-refresh-hours") private var hours = 4
    @State private var confirmClear = false
    var body: some View {
        Group {
            if let date = UserDefaults.standard.object(forKey: "ant-library-sync-" + model.catalogCacheScope) as? Date {
                Text("Last sync · \(date.formatted(date: .abbreviated, time: .shortened))")
            }
            if !model.librarySyncStatus.isEmpty { ProgressView(model.librarySyncStatus) }
            Picker("Refresh interval", selection: $hours) {
                ForEach([1, 4, 12, 24, 72], id: \.self) { Text("\($0) hours").tag($0) }
            }
            Button("Refresh library") { model.refreshLibrary() }
            Button("Clear library cache", role: .destructive) { confirmClear = true }
                .confirmationDialog("Clear this provider's cached catalog?", isPresented: $confirmClear) {
                    Button("Clear cache", role: .destructive) {
                        let scope = model.catalogCacheScope
                        model.resetCatalog()
                        Task { await PersistentCatalogIndex.shared.clear(scope: scope) }
                    }
                    Button("Cancel", role: .cancel) { }
                }
        }
    }
}
