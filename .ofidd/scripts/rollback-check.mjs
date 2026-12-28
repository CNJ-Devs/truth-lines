export default function checkRollback({ files }) {
  const reasons = [];
  if (files.some(file => file.startsWith('skills/truth-lines/scripts/'))) {
    reasons.push('Downstream truth-lines snapshot helper CLI contract changed — verify compatibility and rollback path');
  }
  if (files.some(file => file.startsWith('.claude-plugin/'))) {
    reasons.push('Plugin distribution manifest changed — verify install and upgrade compatibility');
  }
  return { required: reasons.length > 0, reasons };
}
