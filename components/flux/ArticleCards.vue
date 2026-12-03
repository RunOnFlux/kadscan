<script setup lang="ts">
import type { Article } from '~/server/utils/explorer-content'

const props = defineProps<{ articles: Article[] }>()

const heading = computed(() => articlesHeading(props.articles))
const failed = reactive<Record<string, boolean>>({})
const root = ref<HTMLElement | null>(null)

// An image can fail before hydration attaches the error handler.
onMounted(() => {
  root.value?.querySelectorAll<HTMLImageElement>('img[data-article-id]').forEach((img) => {
    if (img.complete && img.naturalWidth === 0 && img.dataset.articleId) failed[img.dataset.articleId] = true
  })
})
</script>

<template>
  <section
    v-if="articles.length"
    ref="root"
    aria-labelledby="flux-news-title"
    class="bg-surface-primary border border-line-default rounded-xl shadow-[0_0_20px_rgba(255,255,255,0.0625)]"
  >
    <div class="flex items-center justify-between gap-3 p-4 border-b border-line-default">
      <h2
        id="flux-news-title"
        class="text-[15px] font-semibold text-font-primary"
      >
        {{ heading }}
      </h2>
      <a
        href="https://runonflux.com"
        target="_blank"
        rel="noopener"
        class="inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap rounded-sm text-[11px] leading-none text-font-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link"
      >
        Hosted by
        <span class="inline-flex items-center px-1.5 py-1 rounded-md bg-btn-bg border border-btn-border">
          <img
            src="/rflux-white-logo.svg"
            alt="Flux"
            width="45"
            height="14"
            class="h-[14px] w-auto"
          >
        </span>
        <span class="sr-only"> (opens in a new tab)</span>
      </a>
    </div>
    <ul class="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
      <li
        v-for="a in articles"
        :key="a.id"
        class="min-w-0"
      >
        <a
          :href="a.url"
          target="_blank"
          rel="noopener"
          class="group flex gap-3 sm:block rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link"
        >
          <div class="relative shrink-0 w-[112px] sm:w-full aspect-[16/9] rounded-lg overflow-hidden bg-surface-skeleton border border-line-default">
            <img
              v-if="a.thumbnailUrl"
              v-show="!failed[a.id]"
              :src="a.thumbnailUrl"
              :data-article-id="a.id"
              alt=""
              width="640"
              height="360"
              loading="lazy"
              referrerpolicy="no-referrer"
              class="absolute inset-0 w-full h-full object-cover"
              @error="failed[a.id] = true"
            >
            <span
              v-if="!a.thumbnailUrl || failed[a.id]"
              aria-hidden="true"
              class="absolute inset-0 flex items-center justify-center bg-surface-disabled text-xs sm:text-sm font-semibold text-font-secondary"
            >
              {{ articleSourceName(a.source) }}
            </span>
          </div>
          <div class="min-w-0 sm:mt-3">
            <p class="text-xs text-font-secondary">
              {{ articleSourceName(a.source) }}<template v-if="formatArticleDate(a.publishedAt)"> · <time :datetime="a.publishedAt">{{ formatArticleDate(a.publishedAt) }}</time></template>
            </p>
            <p class="mt-1 text-sm sm:text-[15px] font-medium leading-snug text-font-primary line-clamp-2 break-words group-hover:text-link-hover">
              {{ a.title }}
            </p>
            <span class="sr-only"> (opens in a new tab)</span>
          </div>
        </a>
      </li>
    </ul>
  </section>
</template>
