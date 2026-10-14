// Country picker for admin store forms. Options come from the route loader
// (countryOptions() in geo.server) so the ISO table stays server-side.
export default function CountrySelect({
  options,
  defaultValue,
}: {
  options: { code: string; name: string }[];
  defaultValue: string;
}) {
  // Keep a legacy free-text value selectable so saving doesn't silently change it
  const known = options.some((o) => o.code === defaultValue);
  return (
    <select id="country" name="country" className="input" defaultValue={defaultValue} required>
      {!known && defaultValue && <option value={defaultValue}>{defaultValue} (unrecognized)</option>}
      {options.map((o) => (
        <option key={o.code} value={o.code}>{o.name}</option>
      ))}
    </select>
  );
}
