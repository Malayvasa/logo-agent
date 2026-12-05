import { executeLinearTool } from "./composio";

// Linear's comment webhook carries only part of the issue: id, title and
// description, but no project. The comment handler needs the project to know
// the comment is on a Logos ticket, so it asks Linear for it.

const ISSUE_PROJECT_QUERY = `query LogoAgentIssueProject($id: String!) {
  issue(id: $id) {
    project { id name }
  }
}`;

/**
 * The name of the project the issue belongs to, or null when the issue has no
 * project. Throws when Linear can't be asked or returns no issue, so callers
 * can fail closed.
 */
export async function fetchIssueProjectName(issueId: string): Promise<string | null> {
  const result = await executeLinearTool("LINEAR_RUN_QUERY_OR_MUTATION", {
    query_or_mutation: ISSUE_PROJECT_QUERY,
    variables: { id: issueId },
  });
  const data = result.data?.data ?? result.data;
  if (!data || !("issue" in data) || !data.issue) {
    throw new Error(`Linear returned no issue for ${issueId}`);
  }
  return data.issue.project?.name ?? null;
}
