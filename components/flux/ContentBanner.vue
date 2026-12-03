<script setup lang="ts">
import type { Campaign } from '~/server/utils/explorer-content'

defineProps<{
  campaign: Campaign | null
  variant: 'home' | 'page'
}>()

const imageFailed = ref(false)
const image = ref<HTMLImageElement | null>(null)

// An image can fail before hydration attaches the error handler.
onMounted(() => {
  if (image.value?.complete && image.value.naturalWidth === 0) imageFailed.value = true
})
</script>

<template>
  <aside
    v-if="campaign"
    aria-label="Sponsored"
    :class="variant === 'home' ? 'min-w-0 -mt-2 lg:mt-0 lg:ml-10 lg:w-[420px] lg:self-center' : 'min-w-0'"
  >
    <a
      :href="campaign.targetUrl"
      target="_blank"
      rel="sponsored noopener noreferrer"
      class="group flex items-center gap-3 p-3 h-full bg-surface-primary border border-line-default rounded-xl shadow-[0_0_20px_rgba(255,255,255,0.0625)] transition-[border-color] hover:border-line-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link"
    >
      <div
        v-if="campaign.imageUrl"
        class="relative shrink-0 aspect-[2/1] rounded-lg overflow-hidden bg-surface-skeleton"
        :class="variant === 'home' ? 'w-[112px] lg:w-[168px]' : 'w-[112px]'"
      >
        <img
          ref="image"
          v-show="!imageFailed"
          :src="campaign.imageUrl"
          alt=""
          width="336"
          height="168"
          loading="lazy"
          referrerpolicy="no-referrer"
          class="absolute inset-0 w-full h-full object-cover"
          @error="imageFailed = true"
        >
      </div>
      <div class="min-w-0 flex-1">
        <span class="inline-flex items-center px-1.5 py-1 rounded-md border border-line-muted bg-surface-secondary text-[11px] font-semibold leading-none text-font-secondary">Sponsored</span>
        <p class="mt-1.5 text-[15px] font-semibold leading-snug text-font-primary line-clamp-2 break-words group-hover:text-link-hover">
          {{ campaign.title }}
        </p>
        <p
          v-if="campaign.description"
          class="mt-0.5 text-[13px] leading-[140%] text-font-secondary break-words hidden"
          :class="variant === 'home' ? 'lg:line-clamp-2' : 'lg:line-clamp-1'"
        >
          {{ campaign.description }}
        </p>
        <span class="sr-only"> (opens in a new tab)</span>
      </div>
    </a>
  </aside>
</template>
