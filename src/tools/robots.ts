interface RobotsRule {
  allow: boolean;
  path: string;
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

function rulePattern(path: string): RegExp {
  const anchored = path.endsWith("$");
  const value = anchored ? path.slice(0, -1) : path;
  const escaped = value
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}${anchored ? "$" : ".*"}`);
}

export function robotsAllows(
  robotsText: string,
  target: URL,
  userAgent: string,
): boolean {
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
      if (value) group.rules.push({ allow: key === "allow", path: value });
    }
  }

  const normalizedAgent = userAgent.toLowerCase();
  const specificGroups = groups.filter((candidate) =>
    candidate.agents.some(
      (agent) => agent !== "*" && normalizedAgent.includes(agent),
    ),
  );
  const matchingLength = specificGroups.reduce(
    (length, candidate) =>
      Math.max(
        length,
        ...candidate.agents
          .filter((agent) => agent !== "*")
          .map((agent) => agent.length),
      ),
    0,
  );
  const selectedGroups = matchingLength
    ? specificGroups.filter((candidate) =>
        candidate.agents.some(
          (agent) => agent !== "*" && agent.length === matchingLength,
        ),
      )
    : groups.filter((candidate) => candidate.agents.includes("*"));
  const targetPath = `${target.pathname}${target.search}`;
  const matches = selectedGroups
    .flatMap(({ rules }) => rules)
    .filter(({ path }) => rulePattern(path).test(targetPath))
    .sort(
      (left, right) =>
        right.path.length - left.path.length ||
        Number(right.allow) - Number(left.allow),
    );
  return matches[0]?.allow ?? true;
}

export async function readRobots(
  origin: string,
  request: typeof fetch,
  userAgent: string,
): Promise<string> {
  const response = await request(new URL("/robots.txt", origin), {
    headers: { "User-Agent": userAgent },
    signal: AbortSignal.timeout(20_000),
    redirect: "manual",
  });
  if (!response.ok) {
    throw new Error(`robots.txt 回傳 HTTP ${response.status}。`);
  }
  return response.text();
}
