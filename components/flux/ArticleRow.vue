<script setup lang="ts">
import type { Article } from '~/server/utils/explorer-content'

const props = defineProps<{ articles: Article[] }>()

const heading = computed(() => articlesHeading(props.articles))
</script>

<template>
  <section
    v-if="articles.length"
    aria-labelledby="flux-news-row-title"
    class="min-w-0 px-4 py-3 bg-surface-primary border border-line-default rounded-xl shadow-[0_0_20px_rgba(255,255,255,0.0625)]"
  >
    <div class="flex items-center justify-between gap-3 mb-1">
      <p
        id="flux-news-row-title"
        class="text-xs font-medium uppercase text-font-secondary"
      >
        {{ heading }}
      </p>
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
    <ul>
      <li
        v-for="a in articles"
        :key="a.id"
        class="flex items-baseline gap-3 min-w-0"
      >
        <a
          :href="a.url"
          target="_blank"
          rel="noopener"
          class="min-w-0 truncate py-1 text-sm text-font-primary rounded-sm hover:text-link-hover hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link"
        >
          {{ a.title }}<span class="sr-only"> (opens in a new tab)</span>
        </a>
        <time
          v-if="formatArticleDate(a.publishedAt)"
          :datetime="a.publishedAt"
          class="hidden sm:block shrink-0 ml-auto text-xs text-font-secondary"
        >{{ formatArticleDate(a.publishedAt) }}</time>
      </li>
    </ul>
  </section>
</template>
