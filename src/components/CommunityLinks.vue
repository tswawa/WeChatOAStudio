<script setup>
import { ref } from 'vue'
import { ExternalLink, Github } from 'lucide-vue-next'
import { AUTHOR_NAME, AUTHOR_GITHUB_URL, PROJECT_GITHUB_URL } from '../config/brand.js'
import { openCommunityLink } from '../community/links.js'

const errorText = ref('')
async function openLink(event, target) {
  errorText.value = ''
  try { await openCommunityLink(event, target) }
  catch (error) { errorText.value = error?.message || '无法打开链接' }
}
</script>

<template>
  <span class="community-links">
    <a :href="PROJECT_GITHUB_URL" target="_blank" rel="noopener noreferrer" data-community-link="repository" @click="openLink($event, 'repository')">
      <Github :size="13" aria-hidden="true" />GitHub 项目
    </a>
    <a :href="AUTHOR_GITHUB_URL" target="_blank" rel="noopener noreferrer" data-community-link="author" @click="openLink($event, 'author')">
      作者 {{ AUTHOR_NAME }}<ExternalLink :size="12" aria-hidden="true" />
    </a>
    <span v-if="errorText" class="link-error" role="status">{{ errorText }}</span>
  </span>
</template>

<style scoped>
.community-links {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 16px;
  min-width: 0;
}

a {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 32px;
  overflow-wrap: anywhere;
}

a:hover {
  text-decoration: underline;
}

a:focus-visible {
  outline: 2px solid var(--link);
  outline-offset: 2px;
}

.link-error {
  color: var(--danger);
  overflow-wrap: anywhere;
}
</style>
