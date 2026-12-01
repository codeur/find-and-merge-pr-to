import * as core from '@actions/core'
import * as github from '@actions/github'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const token = core.getInput('token')
const octokit = github.getOctokit(token)
const searchString = core.getInput('searchString').trim()
const mergeIn = core.getInput('mergeIn').trim()
const mergePull = core.getInput('mergePull').trim().toLowerCase() === 'true'
const owner = github.context.payload?.repository?.owner?.login || github.context.repo.owner
const repo = github.context.payload?.repository?.name || github.context.repo.repo
const bot = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' }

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
              number
              createdAt
              title
              headRef {
                id
                name
              }
              headRefOid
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

// GitHub cuts API calls at 10 seconds and answers 502, and its merges in large repositories take that long
// (up to 12 s in codeur/facture since 2026-11-30), finishing them afterwards only sometimes. Git has no such
// limit: both merges are made in a clone of the two branches, then pushed.
async function mergeBranch(pullRequest) {
  const head = pullRequest.headRef.name
  const git = cloneBranches(mergeIn, head)
  try {
    for (let attempt = 1; ; attempt++) {
      // Same answers as GitHub's merge API, which the deploy scripts read.
      if (attempt > 1) git.fetch(mergeIn)
      if (isAncestor(git, `origin/${head}`, `origin/${mergeIn}`)) throw new Error('Failed to merge: "Already merged"')

      const commit = mergeCommit(git, mergeIn, head, `Merging ${head} in ${mergeIn}`)
      try {
        return push(git, commit, mergeIn)
      } catch (error) {
        // Another merge reached the branch first: merge again on top of it.
        if (!/\[rejected\]/.test(error.stderr) || attempt === 3) throw error
      }
    }
  } finally {
    git.cleanUp()
  }
}

async function mergePullRequest(pullRequest) {
  const base = pullRequest.baseRefName
  const head = pullRequest.headRef.name
  const git = cloneBranches(base, head)
  try {
    if (git('rev-parse', `origin/${head}`) !== pullRequest.headRefOid) {
      throw new Error('Pull request is not ready for merging (its branch moved after its checks)')
    }

    const message = `Merge pull request #${pullRequest.number} from ${owner}/${head}\n\n${pullRequest.title}`
    try {
      // A protected branch takes this push: the pull request is up to date and its checks passed (CLEAN).
      push(git, mergeCommit(git, base, head, message), base)
    } catch (error) {
      if (!/GH006/.test(error.stderr)) throw error
      core.warning(`${base} refused the push, merging through GitHub's API: ${error.stderr}`)
      await mergeThroughApi(pullRequest)
    }
  } finally {
    git.cleanUp()
  }

  // GitHub marks the pull request merged a few seconds after the push. Until then, deleting its branch would close it.
  for (let attempt = 1; !(await isPullRequestMerged(pullRequest.id)); attempt++) {
    if (attempt === 30) return core.warning(`#${pullRequest.number} is not marked merged yet: its branch is kept`)
    await sleep(2000)
  }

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

// Commits and trees only: the merge fetches the few file contents it needs.
function cloneBranches(...branches) {
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'find-and-merge-'))
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: bot.name,
        GIT_AUTHOR_EMAIL: bot.email,
        GIT_COMMITTER_NAME: bot.name,
        GIT_COMMITTER_EMAIL: bot.email
      }
    }).trim()
  git.cleanUp = () => rmSync(dir, { recursive: true, force: true })
  git.fetch = (...names) =>
    git('fetch', '--quiet', '--no-tags', '--filter=blob:none', 'origin', ...names.map(name => `+refs/heads/${name}:refs/remotes/origin/${name}`))

  git('init', '--quiet')
  git('remote', 'add', 'origin', `https://github.com/${owner}/${repo}.git`)
  git('config', 'http.extraheader', `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`)
  git('config', 'remote.origin.promisor', 'true')
  git('config', 'remote.origin.partialclonefilter', 'blob:none')
  const start = Date.now()
  git.fetch(...branches)
  core.info(`Fetched ${branches.join(' and ')} in ${Date.now() - start} ms`)
  return git
}

function mergeCommit(git, base, head, message) {
  let tree
  try {
    tree = git('merge-tree', '--write-tree', `origin/${base}`, `origin/${head}`)
  } catch (error) {
    if (error.status === 1) throw new Error('Failed to merge: "Merge conflict"', { cause: error })
    throw error
  }
  return git('commit-tree', tree, '-p', `origin/${base}`, '-p', `origin/${head}`, '-m', message)
}

// The time of the push measures GitHub's update of the branch, which took up to 9 s in facture on 2026-12-01.
function push(git, commit, branch) {
  const start = Date.now()
  git('push', 'origin', `${commit}:refs/heads/${branch}`)
  core.info(`Pushed ${commit} to ${branch} in ${Date.now() - start} ms`)
}

function isAncestor(git, commit, of) {
  try {
    git('merge-base', '--is-ancestor', commit, of)
    return true
  } catch (error) {
    if (error.status === 1) return false
    throw error
  }
}

function mergeThroughApi(pullRequest) {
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

  return retryOnServerError(merge, () => isPullRequestMerged(pullRequest.id))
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

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
