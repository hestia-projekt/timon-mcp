/**
 * Vocal briefing tools for the standalone host. Mounted with the other
 * host tools on `POST /mcp`. `lib/` does not list them.
 *
 * Inside the daemon the plugin identity only sees the missions and tasks
 * it created. It has no pending-card facade, no project workspace, and it
 * does not call GitHub. These three tools are therefore absent there.
 * The host reads the fleet through the daemon token, which is the view
 * a spoken briefing needs.
 */
/**
 * @param {string} description
 * @param {Record<string, object>} properties
 * @param {string[]} [required]
 */
function schema(description, properties, required) {
  return {
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required ? { required } : {}),
    },
  };
}

const scope = { type: 'string', enum: ['global', 'workspace', 'project'] };
const slug = { type: 'string', minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$' };
const since = { type: 'string', minLength: 1, maxLength: 40 };
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
/** `decide` can stop a mission and can also start one, so it is neither read-only nor idempotent. */
const DECIDE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };

export const REPORT_TOOLS = [
  {
    name: 'activity_report',
    annotations: READ,
    ...schema(
      'Spoken briefing of the work in progress. scope is global, workspace, or project. slug is the workspace name or the project slug, and is required unless scope is global. since is a duration such as 24h, 7d, or 90m, or an ISO time; omitted means the last 24 hours. Returns spoken (short French, priorities first, point markers, no id, SHA, URL, branch name, or issue number; a leading underscore is dropped from a name; a plain pair such as client/serveur keeps both words), items (handle, priority, project, workspace, kind, title_spoken, why, state, and actions whose tool and arguments are already filled), counts by project and in total, and omissions when a task status could not be read. A project or workspace briefing drops other scopes before it keeps at most 24 points. When a task list for one status cannot be read, spoken says so in one sentence and omissions names that status. A project or workspace briefing asks missions with that project, so another scope cannot fill the page of 100; a full page is said aloud and omissions names the status and the project. Waiting cards and tasks are read whole from the byte-capped response, then scoped, then cut. A card list that cannot be read is said aloud. A repository whose open-pull page is full is said aloud, and omissions names that project. Points left out by a per-kind cap or by the 24-point cap are said aloud once, and omissions counts what was left out. Handles stay stable for this briefing session. GitHub is read four repositories at a time, cached for five minutes, and stopped after about ten seconds; pulls that arrived are kept. If GitHub cannot be reached, the briefing still returns and says so in one sentence. When a project origin is present but is not a recognized GitHub URL, spoken says so in one sentence and unrecognized lists that project slug. Pull requests of that project are left out. Recognized forms are https://github.com/owner/repo, git@github.com:owner/repo, and ssh://git@github.com/owner/repo with an optional numeric port, each with an optional .git suffix. A missing origin is skipped with no sentence. Does not count against the host spawn window. Absent inside the daemon: that plugin identity cannot see the fleet, the waiting cards, or the repositories.',
      { scope, slug, since },
      ['scope'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.report.activity(args);
    },
  },
  {
    name: 'next_decision',
    annotations: READ,
    ...schema(
      'The next human decision of the current briefing: a waiting question, kanban plan, or tool approval. Optional scope and slug use the same filter as activity_report. spoken names the position, the place, and the subject: the question text, the plan title, or the approval command. A form with several questions says how many it has and that it is filled in the application; its only options are annuler and passer. An approval offers autoriser only when its command is spoken in full. When a path, a token, a branch, or the length cap removes part of the command, spoken says the command is abbreviated and the target cannot be read, and the only options are refuser and passer. When command is missing, spoken names the tool and says the command cannot be read, with those same two options. passer does not resolve the card. handle is the same point marker as the briefing. remaining counts the decisions still waiting, including this one. An empty queue says there is no decision left. Does not call GitHub: the pull list of the last activity_report in this process is reused for 30 minutes. The reload uses the last 24 hours. Does not count against the host spawn window. Absent inside the daemon.',
      { scope, slug },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.report.next(args);
    },
  },
  {
    name: 'decide',
    needsCaller: true,
    annotations: DECIDE,
    ...schema(
      'Runs the choice for a briefing handle. choice is the option key (un, deux, annuler, lancer, texte, passer, …). Optional comment is a note on a question, the deny message of an approval, or a short precision for the pilot. The call goes through the tool that choice already names, so an answer uses the same journal as answer_question and resolve_approval, and a launch or a stop uses the same spawn window. choice passer calls no tool and writes nothing to the decision journal: the card stays in the briefing and moves to the end of the queue for this session. spoken is one sentence. next is the following decision, in the same shape as next_decision, or says there is none left. The handle is resolved on the period stored with that marker, the same since as the activity_report that issued it, including a period longer than 24 hours. When scope and slug are omitted, the marker is resolved in the scope stored with it, from the underlying object, so a full briefing ceiling does not hide that point. The marker is claimed before the named tool runs, so a second call on that marker does not run the tool. The claim is released only when the failure happens before the mutator. Once that call has returned, a later read that fails keeps the marker consumed and answers with a warning and the produced id when there is one. An exception from the mutator keeps the claim and says the action may already have started, with no automatic retry. When no period was stored, the last 24 hours are used. Does not call GitHub: the pull list of the last activity_report in this process is reused for 30 minutes. A point outside that window stays actionable through the actions already filled on the briefing item. Absent inside the daemon.',
      {
        handle: { type: 'string', minLength: 7, maxLength: 12, pattern: '^point-[1-9][0-9]{0,3}$' },
        choice: { type: 'string', minLength: 1, maxLength: 40, pattern: '^[a-z0-9-]{1,40}$' },
        comment: { type: 'string', minLength: 1, maxLength: 2000 },
        scope,
        slug,
      },
      ['handle', 'choice'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     * @param {{ kind?: string, subject?: string }} caller
     */
    run(ctx, args, caller) {
      return ctx.report.decide(args, caller);
    },
  },
];
