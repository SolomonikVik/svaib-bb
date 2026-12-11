export function ViewProgress({ label, detail, quiet = false }: { label: string; detail?: string; quiet?: boolean }) {
  return <div role="status" className={`svb-view-progress${quiet ? ' svb-view-progress--quiet' : ''}`}>
    <span className="svb-view-progress-spinner" aria-hidden="true" />
    <div><div>{label}</div>{detail && <small>{detail}</small>}</div>
  </div>;
}
