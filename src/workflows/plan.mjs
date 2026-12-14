import fs from 'node:fs';
import { laneName, otherLane } from '../lanes/index.mjs';
import { blindnessText } from '../report.mjs';
import { sha256 } from '../util.mjs';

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

const SECTIONS =
  "Summary; Plan (numbered steps, each with its acceptance check); Verification; Risks and unknowns; Needs the owner's decision (numbered questions, each with your recommended answer, so that replying yes accepts it)";
const STYLE = 'Write plainly and compactly: every sentence carries information, nothing is repeated, and nothing is padded.';

const title = (lane) => (lane === 'claude' ? 'Claude' : 'Codex');
export const draftOrder = (runId) => (parseInt(sha256(runId).slice(0, 2), 16) % 2 ? ['codex', 'claude'] : ['claude', 'codex']);
export const legend = (order) => `Draft A was ${title(order[0])}'s and Draft B was ${title(order[1])}'s.`;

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

export const neutral = (text, order) =>
  [
    [`draft-${order[0]}`, 'draft-a'],
    [`draft-${order[1]}`, 'draft-b'],
    [`critique-by-${order[0]}`, 'critique-by-a'],
    [`critique-by-${order[1]}`, 'critique-by-b'],
  ].reduce((result, [name, letter]) => result.replace(new RegExp(name, 'gi'), letter), text);

const anonymized = (drafts, critiques, order) =>
  [
    `# Draft A\n\n${drafts[order[0]]}`,
    `# Draft B\n\n${drafts[order[1]]}`,
    `# Critique of Draft A, by the author of Draft B\n\n${critiques[order[1]]}`,
    `# Critique of Draft B, by the author of Draft A\n\n${critiques[order[0]]}`,
  ].join('\n\n');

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

export const critiquePrompt = (context, brief, draft) => `${context}

# Your task: critique another agent's plan

Another agent drafted the plan below from the same brief, independently. Check it against the brief and the repository, and report:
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

# The other agent's plan

${draft}`;

export const synthesisPrompt = (context, brief, drafts, critiques, order) => `${context}

# Your task: synthesize one plan

Two agents each drafted a plan from the brief below, without seeing the other's, and then critiqued each other's draft. You may be one of them: judge both drafts on the evidence alone. Merge them into the single best plan.

- Keep each distinct, supported item once.
- Fix every error a critique establishes.
- Where the drafts disagree and the evidence settles it, take the better position and say why in one line.
- Where the evidence doesn't settle it, keep both positions under "Open disagreements".
- Drop nothing silently: list what you leave out under "Left out", each with its reason.
- The owner must be able to read it in ten minutes.

Write Markdown with these sections: ${SECTIONS}; Open disagreements; Left out. ${STYLE}

# Brief

${brief}

${anonymized(drafts, critiques, order)}`;

export const lossPrompt = (context, drafts, critiques, synthesis, order) => `${context}

# Your task: check a synthesis for losses

The synthesis below merges two drafts and two critiques. Compare it with all four. List every distinct item, finding, risk or caveat that the synthesis dropped or distorted, and every claim it makes that neither source nor the repository supports. A loss that the synthesis's "Left out" section states with a reason is not a loss. Ignore differences of wording. Set complete to true only if nothing material is lost. Return JSON that matches the schema.

# Synthesis

${synthesis}

${anonymized(drafts, critiques, order)}`;

export const revisionPrompt = (context, synthesis, losses, drafts, critiques, order) =>
  neutral(
    `${context}

# Your task: revise the synthesis

A checker compared the synthesis below with the drafts and critiques it merged, and reported the losses listed after it. The drafts and critiques follow the losses, labelled A and B so that neither author is known. Everything you need from them is here, so don't look for them elsewhere. For each loss, check it against these sources and the repository. Integrate each one that holds, or add it to "Left out" with the reason it doesn't. Return the whole revised plan with the same sections. ${STYLE}

# Synthesis

${synthesis}

# Reported losses

${JSON.stringify(losses, null, 2)}

${anonymized(drafts, critiques, order)}`,
    order,
  );

export function renderLoss(check, checker, order) {
  const lines = [`# Loss check by ${title(checker)}`, ''];
  if (!check.losses.length) lines.push(check.complete ? 'Nothing material was lost.' : 'The checker judged the synthesis incomplete but named no loss, so nothing was revised. Compare the synthesis with the drafts yourself.');
  else {
    lines.push(check.complete ? 'Judged complete, with these notes:' : 'Losses reported, and given to the synthesizer to revise:', '');
    lines.push(...check.losses.map((loss) => `- **${loss.kind}**: ${loss.item} (from ${loss.source}). ${loss.why}`));
  }
  return [...lines, '', legend(order), ''].join('\n');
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
          prompt: critiquePrompt(context, briefText, drafts[otherLane(lane)]),
          schema: CRITIQUE_SCHEMA,
        }),
      ),
    );
    const critiques = Object.fromEntries(lanes.map((lane, index) => [lane, critiqueResults[index].text]));

    const order = draftOrder(ctx.run.id);
    const lead = ctx.run.spec.synthesizer === 'codex' ? 'codex' : 'claude';
    const checker = otherLane(lead);
    const authored = lanes.flatMap((lane) => [`draft-${lane}`, `critique-by-${lane}`]);
    let synthesis = await ctx.agent({
      id: 'synthesis',
      lane: lead,
      role: 'synthesizer',
      prompt: synthesisPrompt(context, briefText, drafts, critiques, order),
      blind: authored,
    });
    const blind = [['synthesis', synthesis]];
    const loss = await ctx.agent({
      id: 'loss-check',
      lane: checker,
      role: 'loss-checker',
      prompt: lossPrompt(context, drafts, critiques, synthesis.text, order),
      schema: LOSS_SCHEMA,
      blind: authored,
    });
    blind.push(['loss-check', loss]);
    if (!loss.json.complete && loss.json.losses.length) {
      synthesis = await ctx.agent({
        id: 'revision',
        lane: lead,
        role: 'reviser',
        prompt: revisionPrompt(context, synthesis.text, loss.json.losses, drafts, critiques, order),
        blind: authored,
      });
      blind.push(['revision', synthesis]);
    }
    const who = (id) => {
      const step = ctx.run.steps[id];
      return step.lane === step.wanted ? laneName(step.lane) : `${laneName(step.lane)} for ${laneName(step.wanted)}`;
    };
    const seen = blind.map(([id, result]) => `- ${id} (${who(id)}): ${blindnessText(result.blindness)}.`);
    ctx.publish(
      'synthesis.md',
      `${synthesis.text.trimEnd()}\n\n---\n\n${legend(order)} ${title(lead)} synthesized, and ${title(checker)} checked for losses. These steps saw the drafts only as A and B, and crossexam checked their command logs for the run's files:\n\n${seen.join('\n')}\n`,
    );
    ctx.publish('loss-check.md', renderLoss(loss.json, checker, order));
    await ctx.gate('plan', { files: ['synthesis.md', 'loss-check.md'] });
    return { synthesis: ctx.file('synthesis.md') };
  },
};
