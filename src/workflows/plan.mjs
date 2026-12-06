import fs from 'node:fs';
import { laneName, otherLane } from '../lanes/index.mjs';

export const CRITIQUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['sound', 'sound-with-fixes', 'unsound'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'kind', 'claim', 'evidence', 'fix'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
          kind: {
            type: 'string',
            enum: ['wrong-fact', 'missing', 'wrong-order', 'weak-acceptance', 'overreach', 'simpler-alternative', 'risk', 'other'],
          },
          claim: { type: 'string' },
          evidence: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
  },
};

export const LOSS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['complete', 'losses'],
  properties: {
    complete: { type: 'boolean' },
    losses: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'item', 'source', 'why'],
        properties: {
          kind: { type: 'string', enum: ['dropped', 'distorted', 'unsupported'] },
          item: { type: 'string' },
          source: { type: 'string' },
          why: { type: 'string' },
        },
      },
    },
  },
};

const SECTIONS = 'Summary; Plan (numbered steps, each with its acceptance check); Verification; Risks and unknowns; Needs the owner\'s decision';
const STYLE = 'Write plainly and compactly: every sentence carries information, nothing is repeated, and nothing is padded.';

export function preamble(profile = {}, sources = []) {
  const read = [...(profile.context ?? []), ...sources];
  return [
    `You are one of two independent agents, Claude and Codex, working for ${profile.owner ?? 'the project owner'}.`,
    '',
    'Rules:',
    '- Work read-only: never create, edit or delete files, never change Git state, and never start, stop or call servers.',
    ...(profile.constraints ?? []).map((line) => `- ${line}`),
    '- Check claims against the files and code before relying on them, and cite file paths when you do.',
    ...(read.length ? ['', 'Read these first:', ...read.map((file) => `- ${file}`)] : []),
  ].join('\n');
}

export const draftPrompt = (context, brief) => `${context}

# Your task: draft a plan

Read the brief, the files it points to, and whatever else in the repository a claim needs checking against. Then write the plan you would follow to finish this work.

The plan must:
- order the work, saying why each step comes where it does;
- give each step an acceptance check that cannot pass while the step is wrong;
- verify the running application, not only its unit tests;
- name the risks and unknowns, with the cheapest experiment that settles each;
- reuse existing code and tools before building new ones;
- keep the owner's decisions to the few that only they can make.

Challenge the brief where the evidence disagrees with it. Another agent is drafting independently, and each of you will critique the other's draft.

Write Markdown with these sections: ${SECTIONS}. ${STYLE}

# Brief

${brief}`;

export const critiquePrompt = (context, brief, draft, author) => `${context}

# Your task: critique a plan drafted by ${laneName(author)}

${laneName(author)} drafted the plan below from the same brief, independently. Check it against the brief and the repository, and report:
- wrong facts: claims the files or code contradict (cite them);
- missing work the brief requires;
- wrong order or hidden dependencies;
- acceptance checks that could pass while the work is wrong;
- overreach: work the brief doesn't ask for;
- simpler or cheaper alternatives;
- risks it ignores.

Report only what you can support. Where the plan is right, say so through the verdict rather than inventing flaws. Return JSON that matches the schema.

# Brief

${brief}

# The plan by ${laneName(author)}

${draft}`;

export const synthesisPrompt = (context, brief, drafts, critiques) => `${context}

# Your task: synthesize one plan

Claude and Codex each drafted a plan from the brief below, without seeing the other's, and then critiqued each other's draft. Merge them into the single best plan.

- Keep each distinct, supported item once.
- Fix every error a critique establishes.
- Where the drafts disagree and the evidence settles it, take the better position and say why in one line.
- Where the evidence doesn't settle it, keep both positions under "Open disagreements".
- Drop nothing silently: list what you leave out under "Left out", each with its reason.
- The owner must be able to read it in ten minutes.

Write Markdown with these sections: ${SECTIONS}; Open disagreements; Left out. ${STYLE}

# Brief

${brief}

# Draft by Claude

${drafts.claude}

# Draft by Codex

${drafts.codex}

# Codex's critique of Claude's draft

${critiques.codex}

# Claude's critique of Codex's draft

${critiques.claude}`;

export const lossPrompt = (context, drafts, critiques, synthesis) => `${context}

# Your task: check a synthesis for losses

The synthesis below merges two drafts and two critiques. Compare it with all four. List every distinct item, finding, risk or caveat that the synthesis dropped or distorted, and every claim it makes that neither source nor the repository supports. A loss that the synthesis's "Left out" section states with a reason is not a loss. Ignore differences of wording. Set complete to true only if nothing material is lost. Return JSON that matches the schema.

# Synthesis

${synthesis}

# Draft by Claude

${drafts.claude}

# Draft by Codex

${drafts.codex}

# Codex's critique of Claude's draft

${critiques.codex}

# Claude's critique of Codex's draft

${critiques.claude}`;

export const revisionPrompt = (context, synthesis, losses) => `${context}

# Your task: revise the synthesis

A checker compared the synthesis below with the drafts and critiques it merged, and reported the losses listed after it. For each loss, check it against the sources and the repository. Integrate each one that holds, or add it to "Left out" with the reason it doesn't. Return the whole revised plan with the same sections. ${STYLE}

# Synthesis

${synthesis}

# Reported losses

${JSON.stringify(losses, null, 2)}`;

export function renderLoss(check, checker) {
  if (!check.losses.length) return `# Loss check by ${laneName(checker)}\n\nNothing material was lost.\n`;
  return [
    `# Loss check by ${laneName(checker)}`,
    '',
    check.complete ? 'Judged complete despite these notes:' : 'Losses reported, and handled in the revision:',
    '',
    ...check.losses.map((loss) => `- **${loss.kind}**: ${loss.item} (from ${loss.source}). ${loss.why}`),
    '',
  ].join('\n');
}

export default {
  name: 'plan',
  summary: 'Claude and Codex draft independently, critique each other, synthesize one plan, check it for losses, and wait for approval.',
  async run(ctx, { brief, sources = [] }) {
    if (!brief) throw new Error('The plan workflow needs --brief <file>.');
    const briefText = fs.readFileSync(brief, 'utf8');
    const context = preamble(ctx.profile, sources);
    const lanes = ['claude', 'codex'];

    const draftResults = await ctx.parallel(
      lanes.map((lane) => () => ctx.agent({ id: `draft-${lane}`, lane, role: 'drafter', prompt: draftPrompt(context, briefText) })),
    );
    const drafts = Object.fromEntries(lanes.map((lane, index) => [lane, draftResults[index].text]));

    const critiqueResults = await ctx.parallel(
      lanes.map((lane) => () =>
        ctx.agent({
          id: `critique-by-${lane}`,
          lane,
          role: 'critic',
          prompt: critiquePrompt(context, briefText, drafts[otherLane(lane)], otherLane(lane)),
          schema: CRITIQUE_SCHEMA,
        }),
      ),
    );
    const critiques = Object.fromEntries(lanes.map((lane, index) => [lane, critiqueResults[index].text]));

    const lead = ctx.run.spec.synthesizer === 'codex' ? 'codex' : 'claude';
    const checker = otherLane(lead);
    let synthesis = await ctx.agent({ id: 'synthesis', lane: lead, role: 'synthesizer', prompt: synthesisPrompt(context, briefText, drafts, critiques) });
    const loss = await ctx.agent({
      id: 'loss-check',
      lane: checker,
      role: 'loss-checker',
      prompt: lossPrompt(context, drafts, critiques, synthesis.text),
      schema: LOSS_SCHEMA,
    });
    if (!loss.json.complete && loss.json.losses.length) {
      synthesis = await ctx.agent({ id: 'revision', lane: lead, role: 'reviser', prompt: revisionPrompt(context, synthesis.text, loss.json.losses) });
    }
    ctx.write('synthesis.md', synthesis.text);
    ctx.write('loss-check.md', renderLoss(loss.json, checker));
    await ctx.gate('plan', { files: ['synthesis.md', 'loss-check.md'] });
    return { synthesis: ctx.file('synthesis.md') };
  },
};
