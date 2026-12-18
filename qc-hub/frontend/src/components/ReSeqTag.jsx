/** A Gen ID ending in "A" marks a sample that was sent for re-sequencing and re-run (display only). */
export const isReSeq = (gen) => /a$/i.test(String(gen ?? "").trim());

export default function ReSeqTag({ gen }) {
  if (!isReSeq(gen)) return null;
  return (
    <span
      className="ml-1.5 inline-block align-middle rounded-full border border-violet-200 bg-violet-50 px-1.5 py-px text-[10px] font-bold uppercase tracking-wide text-violet-700"
      title="Gen ID ends with A: this sample was re-sequenced"
    >
      Re-seq
    </span>
  );
}
