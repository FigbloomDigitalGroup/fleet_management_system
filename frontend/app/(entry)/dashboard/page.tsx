import EntryRedirect from "../../components/EntryRedirect";

// Overview, from Figbloom's portal and bar: forwards to this person's own area (components/EntryRedirect.tsx).
export default function OverviewEntry() {
  return <EntryRedirect section="dashboard" />;
}
