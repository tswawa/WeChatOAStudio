<script setup>
import CommunityLinks from './CommunityLinks.vue'

defineProps({ demo: { type: Boolean, default: false } })
defineEmits(['notice', 'group'])
</script>

<template>
  <footer class="community-footer" data-testid="community-footer">
    <span class="community-identity">WeChatOAStudio 社区版</span>
    <span v-if="demo" class="community-mode">演示数据，不连接真实公众平台</span>
    <nav class="footer-links" aria-label="项目链接">
      <CommunityLinks />
      <button type="button" data-community-open="notice" @click="$emit('notice')">项目说明</button>
      <button type="button" data-community-open="group" @click="$emit('group')">电商行业交流群</button>
    </nav>
  </footer>
</template>

<style scoped>
.community-footer {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 0 24px;
  min-width: 0;
  padding: 4px 16px;
  border-top: 1px solid var(--border-light);
  background: #fff;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}

.community-identity {
  overflow-wrap: anywhere;
}

.footer-links {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 2px 16px;
  min-width: 0;
}

button {
  min-height: 32px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--link);
  font: inherit;
  cursor: pointer;
}

button:hover {
  text-decoration: underline;
}

button:focus-visible {
  outline: 2px solid var(--link);
  outline-offset: 2px;
}
</style>
