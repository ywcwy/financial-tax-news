interface RobotsRule {
  allow: boolean;
  path: string;
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

function normalizePath(path: string): string {
  return path
    .replace(/[^\x21-\x7e]+/gu, (part) => encodeURI(part))
    .replace(/%[\da-f]{2}/gi, (octet) => {
      const character = String.fromCharCode(
        Number.parseInt(octet.slice(1), 16),
      );
      return /[\w.~\-]/.test(character) ? character : octet.toUpperCase();
    });
}

function rulePattern(path: string): RegExp {
  const anchored = path.endsWith("$");
  const value = anchored ? path.slice(0, -1) : path;
  const escaped = value
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}${anchored ? "$" : ".*"}`);
}

function rulesForAgent(robotsText: string, userAgent: string): RobotsRule[] {
  const groups: RobotsGroup[] = [];
  let group: RobotsGroup | undefined;
  let hasRules = false;
  for (const rawLine of robotsText.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0]?.trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "user-agent") {
      if (!group || hasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        hasRules = false;
      }
      group.agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && group) {
      hasRules = true;
      if (value)
        group.rules.push({
          allow: key === "allow",
          path: normalizePath(value),
        });
    }
  }

  const normalizedAgent = userAgent.toLowerCase();
  const matchesAgent = (agent: string) =>
    agent !== "*" && normalizedAgent.includes(agent);
  const specificGroups = groups.filter((candidate) =>
    candidate.agents.some(matchesAgent),
  );
  const matchingLength = specificGroups.reduce(
    (length, candidate) =>
      Math.max(
        length,
        ...candidate.agents.filter(matchesAgent).map((agent) => agent.length),
      ),
    0,
  );
  const selectedGroups = matchingLength
    ? specificGroups.filter((candidate) =>
        candidate.agents.some(
          (agent) => matchesAgent(agent) && agent.length === matchingLength,
        ),
      )
    : groups.filter((candidate) => candidate.agents.includes("*"));
  return selectedGroups.flatMap(({ rules }) => rules);
}

function allowsPath(rules: RobotsRule[], targetPath: string): boolean {
  const matches = rules
    .filter(({ path }) => rulePattern(path).test(targetPath))
    .sort(
      (left, right) =>
        right.path.length - left.path.length ||
        Number(right.allow) - Number(left.allow),
    );
  return matches[0]?.allow ?? true;
}

export function robotsAllows(
  robotsText: string,
  target: URL,
  userAgent: string,
): boolean {
  return allowsPath(
    rulesForAgent(robotsText, userAgent),
    normalizePath(`${target.pathname}${target.search}`),
  );
}

export function robotsAllowsInScope(
  robotsText: string,
  scope: URL,
  userAgent: string,
): boolean {
  const rules = rulesForAgent(robotsText, userAgent);
  const subtreeBlockLength = Math.max(
    0,
    ...rules
      .filter(
        ({ allow, path }) =>
          !allow &&
          !path.endsWith("$") &&
          rulePattern(path).test(scope.pathname),
      )
      .map(({ path }) => path.length),
  );
  if (!subtreeBlockLength) return true;

  // An Allow rule may cover individual articles under a disallowed directory.
  // The complete rule set is checked again once the candidate URL is known.
  return rules.some(({ allow, path }) => {
    if (!allow || path.length < subtreeBlockLength) return false;
    const prefix = path.split(/[*$]/, 1)[0]!;
    if (path === `${prefix}$`) {
      return (
        prefix.length > scope.pathname.length &&
        prefix.startsWith(scope.pathname)
      );
    }
    return (
      prefix.startsWith(scope.pathname) || scope.pathname.startsWith(prefix)
    );
  });
}

export async function readRobots(
  origin: string,
  request: typeof fetch,
  userAgent: string,
  timeoutMs = 20_000,
  signal?: AbortSignal,
): Promise<string> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await request(new URL("/robots.txt", origin), {
    headers: { "User-Agent": userAgent },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: "manual",
  });
  if (!response.ok) {
    throw new Error(`robots.txt 回傳 HTTP ${response.status}。`);
  }
  return response.text();
}
