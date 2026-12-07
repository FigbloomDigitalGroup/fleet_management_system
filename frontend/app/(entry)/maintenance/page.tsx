import EntryRedirect from "../../components/EntryRedirect";

// Maintenance, from Figbloom's portal and bar: forwards to this person's own area (components/EntryRedirect.tsx).
export default function MaintenanceEntry() {
  return <EntryRedirect section="inspections" />;
}
