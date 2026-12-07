import EntryRedirect from "../../components/EntryRedirect";

// Trips, from Figbloom's portal and bar: forwards to this person's own area (components/EntryRedirect.tsx).
export default function TripsEntry() {
  return <EntryRedirect section="trips" />;
}
