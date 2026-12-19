type Layout = "overview" | "table" | "settings" | "timeline";

export function DashboardSkeleton({ layout = "table" }: { layout?: Layout }) {
  const settings = layout === "settings";
  return (
    <div role="status" aria-label="正在读取数据" className="ops-stack motion-safe:animate-pulse">
      {layout === "overview" && (
        <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
          {[0, 1, 2, 3].map(i => (
            <div key={i} className="ops-panel space-y-4">
              <div className="h-3 w-2/3 rounded bg-slate-100" />
              <div className="h-7 w-1/2 rounded bg-slate-200" />
              <div className="h-3 w-3/4 rounded bg-slate-100" />
            </div>
          ))}
        </div>
      )}
      <div className={layout === "timeline" ? "" : "ops-panel"}>
        {layout !== "timeline" && <div className="mb-4 h-4 w-28 rounded bg-slate-200" />}
        {Array.from({ length: layout === "timeline" ? 2 : settings ? 3 : 6 }, (_, i) => (
          <div key={i} className="flex items-center gap-4 border-t border-slate-100 py-4">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-3 w-24 max-w-full rounded bg-slate-200" />
              <div className="h-2.5 w-2/3 rounded bg-slate-100" />
            </div>
            {!settings && <div className="hidden h-3 w-1/4 rounded bg-slate-100 sm:block" />}
            <div className={settings ? "h-9 w-1/3 rounded-lg bg-slate-100" : "h-5 w-16 rounded-full bg-slate-100"} />
          </div>
        ))}
      </div>
    </div>
  );
}
