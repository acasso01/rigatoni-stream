import SwiftUI

struct PlaybackProgramView: View {
    let item: CatalogItem
    let provider: Provider
    let scope: String
    @State private var programs: EPGNowNext?

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Label("LIVE", systemImage: "circle.fill").font(.caption.bold()).foregroundStyle(.red)
            if let now = programs?.now { Text("Now · \(now.title)").font(.callout) }
            if let next = programs?.next { Text("Next · \(next.title)").font(.caption).foregroundStyle(.white.opacity(0.75)) }
        }
        .task(id: item.scopedID + scope) {
            programs = nil
            let value = await EPGCache.shared.nowNext(streamID: item.id, provider: provider, scope: scope, categoryID: item.categoryID)
            if !Task.isCancelled { programs = value }
        }
    }
}
