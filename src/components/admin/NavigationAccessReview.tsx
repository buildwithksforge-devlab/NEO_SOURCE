import { navigationAccessEvidence, navigationForAccess, type CanFn } from "@/lib/nav-permissions";

export function NavigationAccessReview({ can }: { can: CanFn }) {
  const groups = navigationForAccess(can, false, true);

  if (groups.length === 0) {
    return <p className="text-sm text-muted-foreground">No sidebar destinations matched.</p>;
  }

  return (
    <div className="max-h-80 space-y-4 overflow-y-auto rounded-md border p-3 text-sm">
      {groups.map((group) => (
        <section key={group.title}>
          <h4 className="font-medium">{group.title}</h4>
          <ul className="divide-y">
            {group.items.map((item) => {
              const evidence = navigationAccessEvidence(can, item.to);
              const reason = evidence.matching.map(({ module, feature, action }) =>
                `${module}.${feature}.${action}`,
              ).join(", ");
              return (
                <li key={item.to} className="py-2">
                  <span className="block">{item.label}</span>
                  <span className="break-all text-xs text-muted-foreground">
                    {item.to} · {reason || (item.to === "/approvals" ? "Approval authority" : "Shared workspace page")}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
