module.exports = async ({ github, context, core }) => {
const UPSTREAM_REPO = "llvm/llvm-project";
const API = "https://api.github.com";
const TRACKING_MARKER = "<!-- llvm-issue-review-followup-queue -->";
const STATE_PREFIX = "<!-- followup-queue-state:";
const REVIEW_MARKER = "llvm-repro-witness-comment:";
const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const { owner, repo } = context.repo;
const upstreamToken = process.env.UPSTREAM_TOKEN;
const author = (process.env.COMMENT_AUTHOR || "").trim().toLowerCase();
const queueLabel = (process.env.QUEUE_LABEL || "followup/pending").trim();
const timeZone = (process.env.TIMEZONE || "Asia/Shanghai").trim();
const dailyLimit = positiveInt(process.env.DAILY_LIMIT, 10);
const slotLimit = positiveInt(process.env.SLOT_LIMIT, 5);
const threshold = positiveInt(process.env.THRESHOLD, 20);
const dryRun = String(process.env.DRY_RUN || "false").toLowerCase() === "true";

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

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
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23"
});

function localDateParts(value) {
  const parts = localDateFormatter.formatToParts(new Date(value));
  const result = {};
  for (const part of parts) {
    if (part.type !== "literal") result[part.type] = part.value;
  }
  return {
    date: `${result.year}-${result.month}-${result.day}`,
    hour: Number(result.hour)
  };
}

const now = new Date();
const nowParts = localDateParts(now);
const today = nowParts.date;
const currentSlot = nowParts.hour < 12 ? "morning" : "evening";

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
  return comment.user?.type === "Bot" || login.endsWith("[bot]");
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
        "Posted upstream; no LLVM maintainer follow-up after the review comment"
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

function postedDate(value) {
  return localDateParts(value).date;
}

function ageDays(value) {
  const age = now.getTime() - timeMs(value);
  return Math.max(0, Math.floor(age / 86400000));
}

function pendingRow(item) {
  return `| [#${item.local}](${localIssueUrl(item.issue)}) | ` +
    `[#${item.upstream}](${upstreamIssueUrl(item.upstream)}) | ` +
    `${postedDate(item.sentAt)} | ${ageDays(item.sentAt)}d |`;
}

function outboxRow(item) {
  return `| [#${item.local}](${localIssueUrl(item.issue)}) | ` +
    `[#${item.upstream}](${upstreamIssueUrl(item.upstream)}) |`;
}

function renderBody(gate, pending, outbox, trackNumber, tableCap, stateCap) {
  const shownPending = pending.slice(0, tableCap);
  const shownOutbox = outbox.slice(0, tableCap);
  const state = {
    schema: "llvm-issue-review/followup-queue/v1",
    generated_at: now.toISOString(),
    timezone: timeZone,
    date: today,
    slot: currentSlot,
    limits: { daily: dailyLimit, slot: slotLimit, backlog: threshold },
    usage: { today: gate.sentToday, slot: gate.sentSlot },
    remaining: {
      today: Math.max(0, dailyLimit - gate.sentToday),
      slot: Math.max(0, slotLimit - gate.sentSlot)
    },
    counts: gate.counts,
    gate: { status: gate.status, allowed: gate.allowed, reason: gate.reason },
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
    : "_No pending issues._";

  const outboxTable = shownOutbox.length
    ? [
        "| Local | Upstream |",
        "| --- | --- |",
        ...shownOutbox.map(outboxRow)
      ].join("\n")
    : "_No approved-but-unposted issues._";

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

# Follow-up queue and posting budget

Updated ${now.toISOString()} (${timeZone}). This is the single queue for
"approved but not posted" and "posted but no maintainer follow-up".

- Gate: **${gate.status.toUpperCase()}** — can post **${gate.allowed}** now.
- Reason: ${gate.reason}
- Pool: **${pending.length}** pending / backlog limit **${threshold}**.
- Outbox: **${outbox.length}** approved issue(s) without a review comment.
- Today: **${gate.sentToday}/${dailyLimit}** posts; ${currentSlot} slot:
  **${gate.sentSlot}/${slotLimit}**.
- Checked: ${gate.counts.scanned} open issue(s); followed:
  ${gate.counts.followed}; legacy/manual: ${gate.counts.legacy};
  upstream closed: ${gate.counts.upstream_closed}; errors:
  ${gate.counts.failed}.

The \`${queueLabel}\` label is the in-flight pool. A maintainer comment
(\`OWNER\`, \`MEMBER\`, or \`COLLABORATOR\`) after the latest
\`llvm-repro-witness-comment\` comment removes an issue from the pool.
Approval labels are never removed by this workflow.

## Pending follow-up

${pendingTable}${pendingMore}

## Approved, not posted

${outboxTable}${outboxMore}

## How the gate works

The gate allows at most **${dailyLimit}** posts per day and **${slotLimit}**
per half-day (local time). It also reserves room for the backlog:
\`allowed = min(daily remaining, slot remaining, ${threshold} - pending, outbox)\`.
When pending reaches **${threshold}**, \`allowed\` becomes 0 until maintainers
catch up.

Machine-readable state is in the HTML comment at the top of ${trackingLink};
future publishing automation should read \`gate.allowed\` instead of posting
blindly.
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
const followed = [];
const legacy = [];
const failures = [];
const todayNumbers = new Set();
const slotNumbers = new Set();

const counts = {
  scanned: 0,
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

// Closed local issues that still carry the pool label are no longer in-flight.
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

    for (const comment of marked) {
      const parts = localDateParts(comment.created_at);
      if (parts.date === today) {
        todayNumbers.add(upstreamNumber);
        if ((parts.hour < 12 ? "morning" : "evening") === currentSlot) {
          slotNumbers.add(upstreamNumber);
        }
      }
    }

    if (marked.length === 0) {
      if (hasLabel(issue, queueLabel) && !dryRun) {
        if (await removeQueueLabel(issue)) counts.queue_label_removed += 1;
      }

      if (hasLabel(issue, "commented")) {
        counts.legacy += 1;
        legacy.push(issue.number);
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
      followed.push({
        local: issue.number,
        upstream: upstreamNumber,
        follow: follow.user?.login || "maintainer"
      });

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

const sentToday = todayNumbers.size;
const sentSlot = slotNumbers.size;
const dailyRemaining = Math.max(0, dailyLimit - sentToday);
const slotRemaining = Math.max(0, slotLimit - sentSlot);
const backlogRoom = Math.max(0, threshold - pending.length);

let status = "open";
let allowed = 0;
let reason = "";

if (pending.length >= threshold) {
  status = "backlog";
  reason =
    `${pending.length} pending issue(s) reached the backlog limit of ` +
    `${threshold}; wait for maintainers to catch up.`;
} else if (dailyRemaining === 0) {
  status = "daily-quota";
  reason = `Daily posting quota is exhausted (${sentToday}/${dailyLimit}).`;
} else if (slotRemaining === 0) {
  status = "slot-quota";
  reason =
    `${currentSlot} posting quota is exhausted (${sentSlot}/${slotLimit}).`;
} else if (outbox.length === 0) {
  status = "empty-outbox";
  reason = "No approved issue is waiting to be posted.";
} else {
  allowed = Math.min(
    dailyRemaining,
    slotRemaining,
    backlogRoom,
    outbox.length
  );
  if (allowed === 0) status = "backlog";
  reason =
    `Quota ${dailyRemaining}/${slotRemaining} remaining today/this slot; ` +
    `backlog room ${backlogRoom}; outbox ${outbox.length}.`;
}

const gate = {
  status,
  allowed,
  reason,
  sentToday,
  sentSlot,
  counts
};

let body = renderBody(
  gate,
  pending,
  outbox,
  tracking?.number,
  200,
  500
);
if (body.length > 60000) {
  body = renderBody(gate, pending, outbox, tracking?.number, 50, 50);
}
if (body.length > 60000) {
  body = renderBody(gate, pending, outbox, tracking?.number, 0, 0);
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
        body
      });
    } else {
      const created = await github.rest.issues.create({
        owner,
        repo,
        title: "Follow-up queue and posting budget",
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

core.setOutput("gate", gate.status);
core.setOutput("allowed", String(gate.allowed));
core.setOutput("pool_count", String(pending.length));
core.setOutput("outbox_count", String(outbox.length));
core.setOutput("remaining", String(Math.min(dailyRemaining, slotRemaining)));

const summary = [
  `Gate: **${gate.status}**`,
  `Allowed now: **${gate.allowed}**`,
  `Pending pool: **${pending.length}** / ${threshold}`,
  `Approved not posted: **${outbox.length}**`,
  `Today: **${sentToday}/${dailyLimit}**; ${currentSlot}: ` +
    `**${sentSlot}/${slotLimit}**`,
  `Checked ${counts.scanned}; followed ${counts.followed}; legacy ` +
    `${counts.legacy}; upstream closed ${counts.upstream_closed}; errors ` +
    `${counts.failed}.`,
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
