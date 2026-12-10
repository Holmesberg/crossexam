// Shared by the fake CLIs: what a hunter or a skeptic answers.
// FAKE_HUNT: JSON [{ when: "text in the prompt", findings: [...] }]; FAKE_SKEPTIC: "accept-all" to confirm everything.
export function huntAnswer(required, prompt, env = process.env) {
  if (required.includes('findings') && !required.includes('verdict')) {
    const rules = JSON.parse(env.FAKE_HUNT ?? '[]');
    return { findings: rules.filter((rule) => prompt.includes(rule.when)).flatMap((rule) => rule.findings) };
  }
  if (required.includes('reason')) {
    const planted = prompt.includes('PLANTED-FALSE') && env.FAKE_SKEPTIC !== 'accept-all';
    return { verdict: planted ? 'rejected' : 'confirmed', reason: planted ? 'a guard makes it impossible' : 'the mechanism holds', evidence: 'checked' };
  }
  return undefined;
}
