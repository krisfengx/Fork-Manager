name: Sync upstream

on:
  workflow_dispatch:
    inputs:
      upstream:
        description: '上游仓库，格式 owner/repo'
        required: true
        default: '{{UPSTREAM}}'
        type: string
      branch:
        description: '要同步的分支名'
        required: true
        default: '{{BRANCH}}'
        type: string
      release_mode:
        description: 'Release 同步模式：all=全部缺失，latest=仅最新，none=不同步'
        required: false
        default: '{{RELEASE_MODE}}'
        type: choice
        options:
          - all
          - latest
          - none
      tag_prefix:
        description: '同步前快照 tag 的前缀'
        required: false
        default: '{{TAG_PREFIX}}'
        type: string

permissions:
  contents: write

jobs:
  sync:
    runs-on: ubuntu-latest
    env:
      UP: ${{ inputs.upstream }}
      FK: ${{ github.repository }}
      BRANCH: ${{ inputs.branch }}
      TAG_PREFIX: ${{ inputs.tag_prefix }}
      RELEASE_MODE: ${{ inputs.release_mode }}
    steps:
      - name: Checkout ${{ inputs.branch }}
        uses: actions/checkout@v4
        with:
          ref: ${{ inputs.branch }}
          fetch-depth: 0
          token: ${{ secrets.{{SECRET_NAME}} }}

      - name: Sync from upstream with snapshot
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git remote add upstream "https://github.com/$UP.git"
          git fetch upstream --prune
          STAMP=$(date -u +%Y%m%dT%H%M%SZ)
          BEFORE=$(git rev-parse HEAD)
          SNAP="${TAG_PREFIX}${STAMP}"
          git tag "$SNAP" "$BEFORE"
          git push origin "refs/tags/$SNAP"
          git merge --no-edit "upstream/$BRANCH"
          git push origin "$BRANCH"
          echo "Synced to $(git rev-parse HEAD). Rollback: git reset --hard $SNAP"

      - name: Mirror upstream releases (${{ inputs.release_mode }})
        if: ${{ inputs.release_mode == 'all' || inputs.release_mode == 'latest' }}
        env:
          GH_TOKEN: ${{ secrets.{{SECRET_NAME}} }}
        run: |
          set -euo pipefail
          gh api "repos/$FK/releases?per_page=100" --paginate --jq '.[].tag_name' > /tmp/fork_release_tags.txt
          if [ "$RELEASE_MODE" = "latest" ]; then
            LATEST=$(gh api "repos/$UP/releases/latest" --jq '.tag_name // empty' 2>/dev/null || true)
            if [ -n "$LATEST" ]; then echo "$LATEST" > /tmp/up_release_tags.txt; else : > /tmp/up_release_tags.txt; fi
          else
            gh api "repos/$UP/releases?per_page=100" --paginate --jq '.[].tag_name' > /tmp/up_release_tags.txt
          fi
          COUNT=0
          while IFS= read -r TAG; do
            [ -n "$TAG" ] || continue
            gh api "repos/$UP/releases/tags/$TAG" > /tmp/up_release.json || continue
            UP_ASSETS=$(jq '.assets | length' /tmp/up_release.json)

            if grep -Fxq -- "$TAG" /tmp/fork_release_tags.txt; then
              # 已存在 release：只补 assets（元数据本地已同步，这里仅在云端补附件）
              FK_ASSETS=$(gh api "repos/$FK/releases/tags/$TAG" --jq '.assets | length' 2>/dev/null || echo 0)
              if [ "$UP_ASSETS" -gt 0 ] && [ "$FK_ASSETS" -lt "$UP_ASSETS" ]; then
                echo "Release $TAG exists, filling assets ($FK_ASSETS/$UP_ASSETS)"
                rm -rf /tmp/release-assets && mkdir -p /tmp/release-assets
                gh release download "$TAG" --repo "$UP" --dir /tmp/release-assets --clobber
                if compgen -G "/tmp/release-assets/*" >/dev/null; then
                  gh release upload "$TAG" /tmp/release-assets/* --repo "$FK" --clobber
                fi
                COUNT=$((COUNT + 1))
              else
                echo "Release $TAG already mirrored, skip."
              fi
              continue
            fi

            COUNT=$((COUNT + 1))
            echo "Mirroring release $TAG"
            if ! gh api "repos/$FK/git/ref/tags/$TAG" >/dev/null 2>&1; then
              echo "Creating tag $TAG (via API, no push event)"
              UP_SHA=$(gh api "repos/$UP/git/ref/tags/$TAG" --jq '.object.sha' 2>/dev/null || echo '')
              TARGET_SHA=$(gh api "repos/$UP/git/tags/$UP_SHA" --jq '.object.sha' 2>/dev/null || echo "$UP_SHA")
              jq -n --arg ref "refs/tags/$TAG" --arg sha "$TARGET_SHA" '{ref:$ref, sha:$sha}' > /tmp/new_tag.json
              gh api -X POST "repos/$FK/git/refs" --input /tmp/new_tag.json >/dev/null 2>&1 || echo "Tag create failed, will rely on release creation"
            fi
            jq '{tag_name,name,body,draft,prerelease}' /tmp/up_release.json > /tmp/new_release.json
            gh api -X POST "repos/$FK/releases" --input /tmp/new_release.json >/dev/null
            ASSET_COUNT=$(jq '.assets | length' /tmp/up_release.json)
            if [ "$ASSET_COUNT" -gt 0 ]; then
              rm -rf /tmp/release-assets && mkdir -p /tmp/release-assets
              gh release download "$TAG" --repo "$UP" --dir /tmp/release-assets --clobber
              if compgen -G "/tmp/release-assets/*" >/dev/null; then
                gh release upload "$TAG" /tmp/release-assets/* --repo "$FK" --clobber
              fi
            else
              echo "No assets to mirror."
            fi
            echo "$TAG" >> /tmp/fork_release_tags.txt
            echo "Release $TAG mirrored."
          done < /tmp/up_release_tags.txt
          echo "Mirrored $COUNT release(s)."
