module.exports = async ({ github, context, core }) => {
const UPSTREAM_REPO = "llvm/llvm-project";
const API = "https://api.github.com";
const TRACKING_MARKER = "<!-- llvm-issue-review-followup-queue -->";
const TRACKING_TITLE = "Unscreened frontend follow-up queue";
const STATE_PREFIX = "<!-- followup-queue-state:";
const REVIEW_MARKER = "llvm-repro-witness-comment:";
const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const BOT_LOGINS = new Set(["llvmbot", "github-actions"]);

const { owner, repo } = context.repo;
const upstreamToken = process.env.UPSTREAM_TOKEN;
const author = (process.env.COMMENT_AUTHOR || "").trim().toLowerCase();
const queueLabel = (process.env.QUEUE_LABEL || "followup/pending").trim();
const frontendLabel = (process.env.FRONTEND_LABEL || "upstream/frontend").trim();
const timeZone = (process.env.TIMEZONE || "Asia/Shanghai").trim();
const dryRun = String(process.env.DRY_RUN || "false").toLowerCase() === "true";

if (!upstreamToken) {
  core.setFailed(
    "Missing LLVM_READ_TOKEN, LLVM_READ_SECRET, or " +
      "UPSTREAM_GITHUB_TOKEN. The follow-up queue needs a token that " +
      `can read ${UPSTREAM_REPO} issues.`
  );
  return;
}

if (!author) {
  core.setFailed("Comment author is empty.");
  return;
}

function labelsOf(issue) {
  return (issue.labels || [])
    .map((item) => (typeof item === "string" ? item : item.name))
    .filter(Boolean);
}

function hasLabel(issue, name) {
  const wanted = name.toLowerCase();
  return labelsOf(issue).some((item) => item.toLowerCase() === wanted);
}

function hasSuspendLabel(issue) {
  return labelsOf(issue).some((item) => item.toLowerCase().startsWith("suspend/"));
}

function isFrontend(issue) {
  return hasLabel(issue, frontendLabel);
}

function getUpstreamNumber(body) {
  const match = (body || "").match(
    /https?:\/\/github\.com\/llvm\/llvm-project\/issues\/(\d+)/i
  );
  return match ? Number(match[1]) : null;
}

function timeMs(value) {
  const parsed = new Date(value || 0).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

const localDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

function localDate(value) {
  const parts = localDateFormatter.formatToParts(new Date(value));
  const result = {};
  for (const part of parts) {
    if (part.type !== "literal") result[part.type] = part.value;
  }
  return `${result.year}-${result.month}-${result.day}`;
}

const now = new Date();

const upstreamHeaders = {
  Authorization: `Bearer ${upstreamToken}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "llvm-issue-review-followup-queue"
};

async function fetchJson(url, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { headers: upstreamHeaders });
    } catch (error) {
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
        continue;
      }
      throw error;
    }

    if (response.status === 404 || response.status === 410) return null;

    if (response.ok) return response.json();

    const detail = (await response.text()).slice(0, 300);
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = Number(response.headers.get("retry-after") || 0);
    const retryable =
      response.status === 429 ||
      response.status >= 500 ||
      (response.status === 403 &&
        (remaining === "0" || retryAfter > 0));

    if (retryable && attempt < attempts) {
      const waitMs = retryAfter > 0 ? retryAfter * 1000 : 3000 * attempt;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    throw new Error(`HTTP ${response.status} ${detail}`);
  }
}

async function fetchUpstreamIssue(number) {
  return fetchJson(`${API}/repos/${UPSTREAM_REPO}/issues/${number}`);
}

async function fetchUpstreamComments(issue) {
  const total = Number(issue.comments || 0);
  if (total === 0) return [];

  const pages = Math.ceil(total / 100);
  const comments = [];

  for (let page = 1; page <= pages; page++) {
    if (page > 100) {
      core.warning(
        `Upstream #${issue.number}: more than 100 comment pages; stopping.`
      );
      break;
    }

    const rows = await fetchJson(
      `${API}/repos/${UPSTREAM_REPO}/issues/${issue.number}` +
        `/comments?per_page=100&page=${page}`
    );

    if (!Array.isArray(rows) || rows.length === 0) break;
    comments.push(...rows);
    if (rows.length < 100) break;
  }

  return comments;
}

function isAuthor(comment) {
  return (comment.user?.login || "").toLowerCase() === author;
}

function isBot(comment) {
  const login = (comment.user?.login || "").toLowerCase();
  return (
    comment.user?.type === "Bot" ||
    login.endsWith("[bot]") ||
    BOT_LOGINS.has(login)
  );
}

function isMaintainer(comment) {
  if (!comment.user || isAuthor(comment) || isBot(comment)) return false;
  const association = (comment.author_association || "").toUpperCase();
  return MAINTAINER_ASSOCIATIONS.has(association);
}

function reviewComments(comments) {
  return comments
    .filter(
      (comment) =>
        isAuthor(comment) && (comment.body || "").includes(REVIEW_MARKER)
    )
    .sort((a, b) => timeMs(a.created_at) - timeMs(b.created_at));
}

async function ensureQueueLabel() {
  try {
    await github.rest.issues.getLabel({ owner, repo, name: queueLabel });
    return;
  } catch (error) {
    if (error.status !== 404) throw error;
  }

  try {
    await github.rest.issues.createLabel({
      owner,
      repo,
      name: queueLabel,
      color: "fbca04",
      description:
        "Frontend review posted; no LLVM maintainer follow-up after the review comment"
    });
  } catch (error) {
    if (error.status !== 422) throw error;
  }
}

async function addQueueLabel(issue) {
  if (hasLabel(issue, queueLabel)) return false;
  await ensureQueueLabel();
  await github.rest.issues.addLabels({
    owner,
    repo,
    issue_number: issue.number,
    labels: [queueLabel]
  });
  return true;
}

async function removeQueueLabel(issue) {
  if (!hasLabel(issue, queueLabel)) return false;
  try {
    await github.rest.issues.removeLabel({
      owner,
      repo,
      issue_number: issue.number,
      name: queueLabel
    });
    return true;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

function localIssueUrl(issue) {
  return issue.html_url || `https://github.com/${owner}/${repo}/issues/${issue.number}`;
}

function upstreamIssueUrl(number) {
  return `https://github.com/${UPSTREAM_REPO}/issues/${number}`;
}

function ageDays(value) {
  const age = now.getTime() - timeMs(value);
  return Math.max(0, Math.floor(age / 86400000));
}

function pendingRow(item) {
  return `| [#${item.local}](${localIssueUrl(item.issue)}) | ` +
    `[#${item.upstream}](${upstreamIssueUrl(item.upstream)}) | ` +
    `${localDate(item.sentAt)} | ${ageDays(item.sentAt)}d |`;
}

function outboxRow(item) {
  return `| [#${item.local}](${localIssueUrl(item.issue)}) | ` +
    `[#${item.upstream}](${upstreamIssueUrl(item.upstream)}) |`;
}

function renderBody(counts, pending, outbox, trackNumber, tableCap, stateCap) {
  const shownPending = pending.slice(0, tableCap);
  const shownOutbox = outbox.slice(0, tableCap);
  const state = {
    schema: "llvm-issue-review/followup-queue/v1",
    generated_at: now.toISOString(),
    timezone: timeZone,
    counts,
    outbox: outbox.slice(0, stateCap).map((item) => [
      item.local,
      item.upstream
    ]),
    outbox_truncated: outbox.length > stateCap,
    pending: pending.slice(0, stateCap).map((item) => [
      item.local,
      item.upstream,
      item.sentAt,
      ageDays(item.sentAt)
    ]),
    pending_truncated: pending.length > stateCap
  };

  const stateJson = JSON.stringify(state);
  const pendingTable = shownPending.length
    ? [
        "| Local | Upstream | Posted | Age |",
        "| --- | --- | --- | --- |",
        ...shownPending.map(pendingRow)
      ].join("\n")
    : "_No posted issue is waiting for a maintainer follow-up._";

  const outboxTable = shownOutbox.length
    ? [
        "| Local | Upstream |",
        "| --- | --- |",
        ...shownOutbox.map(outboxRow)
      ].join("\n")
    : "_No approved issue is waiting to be posted._";

  const pendingMore =
    pending.length > shownPending.length
      ? `\n\n${pending.length - shownPending.length} more pending issue(s) are ` +
        `available with the \`${queueLabel}\` label.`
      : "";
  const outboxMore =
    outbox.length > shownOutbox.length
      ? `\n\n${outbox.length - shownOutbox.length} more outbox issue(s) are ` +
        `not shown here.`
      : "";

  const trackingLink = trackNumber ? `#${trackNumber}` : "this issue";

  return `${TRACKING_MARKER}
${STATE_PREFIX}${stateJson} -->

# ${TRACKING_TITLE}

Updated ${now.toISOString()} (${timeZone}).

- **Needs screening:** **${pending.length}** posted review comment(s) with no
  later maintainer follow-up.
- **Approved, not posted:** **${outbox.length}** issue(s).
- **Already followed:** **${counts.followed}** issue(s).
- Checked: ${counts.scanned} open issue(s), ${counts.frontend} frontend,
  ${counts.non_frontend} skipped as non-frontend; legacy/manual:
  ${counts.legacy}; upstream closed: ${counts.upstream_closed}; errors:
  ${counts.failed}.

Only issues carrying \`${frontendLabel}\` enter this queue. The
\`${queueLabel}\` label is the in-flight pool. A maintainer comment
(\`OWNER\`, \`MEMBER\`, or \`COLLABORATOR\`) after the latest
\`llvm-repro-witness-comment\` comment removes an issue from the pool.
This workflow only reports the queue; it does not post upstream comments and
does not enforce a posting rate. Review pacing stays manual.

## Needs screening

${pendingTable}${pendingMore}

## Approved, not posted

${outboxTable}${outboxMore}

## What counts as screened

An upstream issue is screened when someone with an \`OWNER\`, \`MEMBER\`, or
\`COLLABORATOR\` association comments after the reviewer's latest
\`llvm-repro-witness-comment\` comment. Bot comments do not count.

Machine-readable state is in the HTML comment at the top of ${trackingLink}.
`;
}

const allIssues = await github.paginate(
  github.rest.issues.listForRepo,
  { owner, repo, state: "all", per_page: 100 }
);

const tracking = allIssues.find(
  (issue) =>
    !issue.pull_request && (issue.body || "").includes(TRACKING_MARKER)
);

const openIssues = allIssues.filter(
  (issue) =>
    !issue.pull_request &&
    issue.state === "open" &&
    (!tracking || issue.number !== tracking.number)
);

const closedQueueIssues = allIssues.filter(
  (issue) =>
    !issue.pull_request &&
    issue.state === "closed" &&
    hasLabel(issue, queueLabel) &&
    (!tracking || issue.number !== tracking.number)
);

const pending = [];
const outbox = [];
const failures = [];

const counts = {
  scanned: 0,
  frontend: 0,
  non_frontend: 0,
  no_link: 0,
  draft: 0,
  outbox: 0,
  pending: 0,
  followed: 0,
  legacy: 0,
  upstream_closed: 0,
  queue_label_added: 0,
  queue_label_removed: 0,
  closed_queue_cleaned: 0,
  failed: 0
};

for (const issue of closedQueueIssues) {
  counts.closed_queue_cleaned += 1;
  if (!dryRun) {
    try {
      if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
    } catch (error) {
      counts.failed += 1;
      failures.push(`#${issue.number}: ${error.message}`);
    }
  }
}

for (const issue of openIssues) {
  counts.scanned += 1;

  if (!isFrontend(issue)) {
    counts.non_frontend += 1;
    if (hasLabel(issue, queueLabel) && !dryRun) {
      try {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      } catch (error) {
        counts.failed += 1;
        failures.push(`#${issue.number}: ${error.message}`);
      }
    }
    continue;
  }

  counts.frontend += 1;
  const upstreamNumber = getUpstreamNumber(issue.body);

  if (!upstreamNumber) {
    counts.no_link += 1;
    if (hasLabel(issue, queueLabel) && !dryRun) {
      try {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      } catch (error) {
        counts.failed += 1;
        failures.push(`#${issue.number}: ${error.message}`);
      }
    }
    continue;
  }

  try {
    const upstream = await fetchUpstreamIssue(upstreamNumber);

    if (!upstream) {
      counts.upstream_closed += 1;
      if (hasLabel(issue, queueLabel) && !dryRun) {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      }
      core.warning(
        `#${issue.number}: upstream #${upstreamNumber} is unavailable; ` +
          "removed from the pool."
      );
      continue;
    }

    if (upstream.pull_request) {
      counts.no_link += 1;
      if (hasLabel(issue, queueLabel) && !dryRun) {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      }
      continue;
    }

    if (upstream.state !== "open") {
      counts.upstream_closed += 1;
      if (hasLabel(issue, queueLabel) && !dryRun) {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      }
      continue;
    }

    const comments = await fetchUpstreamComments(upstream);
    const marked = reviewComments(comments);

    if (marked.length === 0) {
      if (hasLabel(issue, queueLabel) && !dryRun) {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      }

      if (hasLabel(issue, "commented")) {
        counts.legacy += 1;
        continue;
      }

      if (hasLabel(issue, "approved") && !hasSuspendLabel(issue)) {
        counts.outbox += 1;
        outbox.push({ local: issue.number, upstream: upstreamNumber, issue });
      } else {
        counts.draft += 1;
      }
      continue;
    }

    const latestReview = marked[marked.length - 1];
    const sentAt = latestReview.created_at;
    const sentMs = timeMs(sentAt);
    const follow = comments
      .filter((comment) => isMaintainer(comment))
      .sort((a, b) => timeMs(a.created_at) - timeMs(b.created_at))
      .find((comment) => timeMs(comment.created_at) > sentMs);

    if (follow) {
      counts.followed += 1;
      if (hasLabel(issue, queueLabel) && !dryRun) {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      }
      continue;
    }

    counts.pending += 1;
    pending.push({
      local: issue.number,
      upstream: upstreamNumber,
      sentAt,
      issue
    });

    if (!dryRun && !hasLabel(issue, queueLabel)) {
      if (await addQueueLabel(issue)) counts.queue_label_added += 1;
    }
  } catch (error) {
    counts.failed += 1;
    failures.push(`#${issue.number}: ${error.message}`);
    core.warning(`#${issue.number}: ${error.message}`);
  }
}

pending.sort((a, b) => timeMs(a.sentAt) - timeMs(b.sentAt));
outbox.sort((a, b) => a.local - b.local);

let body = renderBody(counts, pending, outbox, tracking?.number, 200, 500);
if (body.length > 60000) {
  body = renderBody(counts, pending, outbox, tracking?.number, 50, 50);
}
if (body.length > 60000) {
  body = renderBody(counts, pending, outbox, tracking?.number, 0, 0);
}

let trackingNumber = tracking?.number || null;

if (!dryRun) {
  try {
    if (tracking) {
      if (tracking.state === "closed") {
        await github.rest.issues.update({
          owner,
          repo,
          issue_number: tracking.number,
          state: "open"
        });
      }

      await github.rest.issues.update({
        owner,
        repo,
        issue_number: tracking.number,
        title: TRACKING_TITLE,
        body
      });
    } else {
      const created = await github.rest.issues.create({
        owner,
        repo,
        title: TRACKING_TITLE,
        body
      });
      trackingNumber = created.data.number;
      core.info(`Created tracking issue #${trackingNumber}.`);
    }
  } catch (error) {
    counts.failed += 1;
    failures.push(`tracking issue: ${error.message}`);
    core.warning(`Tracking issue update failed: ${error.message}`);
  }
}

core.setOutput("pending_count", String(pending.length));
core.setOutput("outbox_count", String(outbox.length));
core.setOutput("followed_count", String(counts.followed));

const summary = [
  `Needs screening: **${pending.length}**`,
  `Approved not posted: **${outbox.length}**`,
  `Already followed: **${counts.followed}**`,
  `Checked ${counts.scanned} open, ${counts.frontend} frontend, ` +
    `${counts.non_frontend} non-frontend; legacy ${counts.legacy}; ` +
    `upstream closed ${counts.upstream_closed}; errors ${counts.failed}.`,
  trackingNumber ? `Tracking issue: #${trackingNumber}` : "Tracking issue: dry run"
].join("\n");

core.info(summary.replace(/\*\*/g, ""));
core.summary.addRaw(summary).addEOL().write();

if (failures.length > 0) {
  core.warning(`${failures.length} failure(s):\n${failures.slice(0, 20).join("\n")}`);
  core.setFailed(
    `${failures.length} issue(s) failed. The queue was updated for the ` +
      "issues that succeeded; re-run after fixing the errors."
  );
}
};
