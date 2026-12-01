import * as core from '@actions/core'
import * as github from '@actions/github'

const token = core.getInput('token')
const octokit = github.getOctokit(token)
const searchString = core.getInput('searchString').trim()
const mergeIn = core.getInput('mergeIn').trim()
const mergePull = core.getInput('mergePull').trim().toLowerCase() === 'true'
const owner = github.context.payload?.repository?.owner?.login || github.context.repo.owner
const repo = github.context.payload?.repository?.name || github.context.repo.repo

async function main() {
  try {
    if (!searchString) throw new Error('searchString is required')
    if (!mergeIn && !mergePull) throw new Error('Neither mergeIn or mergePull is specified')

    let pullRequest = await getPullRequest()

    let queryAttemptCount = 0
    while ([pullRequest.mergeable, pullRequest.mergeStateStatus].includes('UNKNOWN') && queryAttemptCount < 10) {
      await sleep(1000)
      pullRequest = await getPullRequest()
      queryAttemptCount++
    }

    if (pullRequest.mergeable !== 'MERGEABLE' || (pullRequest.mergeStateStatus !== 'CLEAN' && mergePull)) {
      throw new Error(
        `Pull request is not ready for merging (Mergeable: ${pullRequest.mergeable}, Merge state status: ${pullRequest.mergeStateStatus})`
      )
    }

    if (mergePull) {
      await mergePullRequest(pullRequest)
    } else if (mergeIn) {
      await mergeBranch(pullRequest)
    }
  } catch (error) {
    core.info(error.stack || String(error))
    core.setFailed(error.message || String(error))
  }
}

main()

async function getPullRequest() {
  const searchResult = await octokit.graphql(
    `
      query targetPullRequest($queryString: String!) {
        search(last: 10, query: $queryString, type: ISSUE) {
          nodes {
            ... on PullRequest {
              id
              createdAt
              title
              headRef {
                id
                name
              }
              baseRefName
              mergeable
              mergeStateStatus
              checksUrl
              repository {
                id
              }
            }
          }
        }
      }
    `,
    {
      queryString: `is:pr is:open ${searchString} repo:${owner}/${repo}`
    }
  )

  const escapedSearchString = escapeRegExp(searchString)
  const regex = new RegExp(`(^|[^a-zA-Z0-9])${escapedSearchString}([^a-zA-Z0-9]|$)`, 'i')
  const titleRegex = new RegExp(`^${escapedSearchString}([^a-zA-Z0-9]|$)`, 'i')
  const matchedPRs = searchResult.search.nodes.filter(pr =>
    (pr.headRef && pr.headRef.name && regex.test(pr.headRef.name)) || (pr.title && titleRegex.test(pr.title))
  )

  if (matchedPRs.length === 0) {
    throw new Error(`No pull request found matching branch or title for ${searchString}`)
  } else if (matchedPRs.length > 1) {
    core.warning(`Multiple pull requests found matching branch or title for ${searchString}, using the most recent one.`)
  }

  return matchedPRs.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0]
}

async function mergeBranch(pullRequest) {
  const merge = () =>
    octokit.graphql(
      `
        mutation mergeBranch($base: String!, $commitMessage: String!, $head: String!, $repositoryId: ID!){
          mergeBranch(input: { base: $base, commitMessage: $commitMessage, head: $head, repositoryId: $repositoryId }) {
            clientMutationId
          }
        }
      `,
      {
        base: mergeIn,
        commitMessage: `Merging ${pullRequest.headRef.name} in ${mergeIn}`,
        head: pullRequest.headRef.name,
        repositoryId: pullRequest.repository.id
      }
    )

  return retryOnServerError(merge, () => isBranchMerged(pullRequest.headRef.name))
}

async function mergePullRequest(pullRequest) {
  const merge = () =>
    octokit.graphql(
      `
        mutation mergePullRequest($pullRequestId: ID!){
          mergePullRequest(input: { pullRequestId: $pullRequestId }) {
            clientMutationId
          }
        }
      `,
      {
        pullRequestId: pullRequest.id
      }
    )

  await retryOnServerError(merge, () => isPullRequestMerged(pullRequest.id))

  return octokit.graphql(
    `
      mutation deleteRef($refId: ID!){
        deleteRef(input: { refId: $refId }) {
          clientMutationId
        }
      }
    `,
    {
      refId: pullRequest.headRef.id
    }
  )
}

// GitHub answers 502 when a call lasts more than 10 seconds, sometimes after the merge went through.
async function retryOnServerError(merge, isMerged) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await merge()
    } catch (error) {
      if (!(error.status >= 500) || attempt === 3) throw error
      core.warning(`GitHub answered ${error.status} on attempt ${attempt}, checking whether the merge went through`)
      await sleep(5000)
      if (await isMerged()) return
    }
  }
}

async function isPullRequestMerged(pullRequestId) {
  const { node } = await octokit.graphql(
    `
      query pullRequestMerged($pullRequestId: ID!) {
        node(id: $pullRequestId) {
          ... on PullRequest {
            merged
          }
        }
      }
    `,
    { pullRequestId }
  )
  return node.merged
}

async function isBranchMerged(head) {
  const { repository } = await octokit.graphql(
    `
      query branchMerged($owner: String!, $repo: String!, $base: String!, $head: String!) {
        repository(owner: $owner, name: $repo) {
          ref(qualifiedName: $base) {
            compare(headRef: $head) {
              aheadBy
            }
          }
        }
      }
    `,
    { owner, repo, base: mergeIn, head }
  )
  return repository.ref.compare.aheadBy === 0
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
