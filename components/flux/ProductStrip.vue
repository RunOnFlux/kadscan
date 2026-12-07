<script setup lang="ts">
import type { Product } from '~/server/utils/explorer-content'
import { VISIBLE_PRODUCTS, productAccent, productCtaFilled, productInitials } from '~/server/utils/explorer-content'

const props = defineProps<{ products: Product[] }>()

// Accent is a validated #RRGGBB (Flux Blue Wave when the product has none); nothing else reaches the style attribute.
const tiles = computed(() =>
  props.products.map((p) => ({
    ...p,
    accent: productAccent(p),
    filled: productCtaFilled(p),
    initials: productInitials(p.name),
  })),
)
// With more tiles than fit on desktop, the next one peeks in so the strip reads as scrollable.
const scrolls = computed(() => props.products.length > VISIBLE_PRODUCTS)
const failed = reactive<Record<string, boolean>>({})
const root = ref<HTMLElement | null>(null)

// An icon can fail before hydration attaches the error handler.
onMounted(() => {
  root.value?.querySelectorAll<HTMLImageElement>('img[data-product-id]').forEach((img) => {
    if (img.complete && img.naturalWidth === 0 && img.dataset.productId) failed[img.dataset.productId] = true
  })
})
</script>

<template>
  <section
    v-if="tiles.length"
    ref="root"
    aria-labelledby="flux-products-title"
    class="bg-surface-primary border border-line-default rounded-xl shadow-[0_0_20px_rgba(255,255,255,0.0625)] mb-4"
  >
    <div class="p-4 pb-0">
      <h2
        id="flux-products-title"
        class="text-[15px] font-semibold text-font-primary"
      >
        Flux ecosystem products
      </h2>
    </div>
    <!-- One sideways-scrolling strip. It needs no script: it is a focusable region, so arrow keys scroll it. -->
    <div
      class="flux-products-strip"
      :class="{ 'flux-products-scroll': scrolls }"
      role="region"
      aria-label="Flux ecosystem products"
      tabindex="0"
    >
      <a
        v-for="p in tiles"
        :key="p.id"
        :href="p.targetUrl"
        target="_blank"
        rel="noopener"
        class="flux-product group"
        :class="{ 'flux-product-outline': !p.filled }"
        :style="{ '--tile-accent': p.accent }"
      >
        <span class="flex items-center gap-2.5 min-w-0">
          <span
            class="flux-product-icon"
            aria-hidden="true"
          >
            <img
              v-if="p.iconUrl && !failed[p.id]"
              :src="p.iconUrl"
              :data-product-id="p.id"
              alt=""
              width="36"
              height="36"
              loading="lazy"
              referrerpolicy="no-referrer"
              @error="failed[p.id] = true"
            >
            <template v-else>{{ p.initials }}</template>
          </span>
          <span class="min-w-0 text-[15px] font-semibold text-font-primary break-words">{{ p.name }}</span>
        </span>
        <span
          v-if="p.tagline"
          class="text-sm leading-snug text-font-secondary break-words"
        >{{ p.tagline }}</span>
        <span class="flux-product-cta group-hover:underline">{{ p.ctaLabel }} <span aria-hidden="true">→</span></span>
        <span class="sr-only"> (opens in a new tab)</span>
      </a>
    </div>
  </section>
</template>

<style scoped>
/* --strip-tile is the tile width: about 1.2 tiles on phones, 2.2 on tablets, and on desktop (992px+)
   exactly 4, or 4 plus an 18% peek of the fifth when there are 5 or 6. The 4px side padding,
   cancelled by the margin, keeps focus rings inside the scroll box. */
.flux-products-strip {
  --strip-gap: 12px;
  --strip-tile: calc((100% - var(--strip-gap)) / 1.2);
  display: flex;
  gap: var(--strip-gap);
  margin: 0 12px;
  padding: 12px 4px 16px;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scroll-snap-type: x mandatory;
  scroll-padding-inline: 4px;
  scrollbar-width: thin;
  scrollbar-color: rgb(var(--line-strong)) transparent;
  border-radius: 8px;
}

.flux-products-strip:focus-visible {
  outline: 2px solid rgb(var(--link));
  outline-offset: 2px;
}

@media (prefers-reduced-motion: no-preference) {
  .flux-products-strip {
    scroll-behavior: smooth;
  }
}

@media (min-width: 576px) {
  .flux-products-strip {
    --strip-tile: calc((100% - 2 * var(--strip-gap)) / 2.2);
  }
}

@media (min-width: 992px) {
  .flux-products-strip {
    --strip-tile: calc((100% - 3 * var(--strip-gap)) / 4);
  }

  .flux-products-strip.flux-products-scroll {
    --strip-tile: calc((100% - 4 * var(--strip-gap)) / 4.18);
  }
}

/* Flex items in one row stretch to the tallest, so tiles keep equal heights. position: relative
   keeps the absolutely placed sr-only text inside the scroller instead of widening the page. */
.flux-product {
  position: relative;
  flex: 0 0 var(--strip-tile);
  scroll-snap-align: start;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  min-height: 132px;
  padding: 14px 16px 16px;
  border: 1px solid rgb(var(--line-default));
  border-top: 4px solid var(--tile-accent, #2B61D1);
  border-radius: 8px;
  background: rgb(var(--surface-primary));
  transition: border-color 0.15s ease;
}

.flux-product:hover {
  border-color: rgb(var(--line-strong));
  border-top-color: var(--tile-accent, #2B61D1);
}

.flux-product:focus-visible {
  outline: 2px solid rgb(var(--link));
  outline-offset: 2px;
}

.flux-product-icon {
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 8px;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--tile-accent, #2B61D1);
  color: #FFFFFF;
  font-size: 16px;
  font-weight: 700;
}

/* A white chip keeps dark logos visible in the dim and dark themes. */
.flux-product-icon img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #FFFFFF;
}

/* White text needs 4.5:1 on the accent; an accent that fails gets dark text. */
.flux-product-outline .flux-product-icon {
  color: #000000;
}

/* Filled in the accent with white text when that reaches 4.5:1, otherwise outlined in the accent
   with dark text on white, which stays readable in every theme. */
.flux-product-cta {
  margin-top: auto;
  align-self: flex-start;
  padding: 6px 12px;
  border: 2px solid var(--tile-accent, #2B61D1);
  border-radius: 8px;
  background: var(--tile-accent, #2B61D1);
  color: #FFFFFF;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.25;
}

.flux-product-outline .flux-product-cta {
  background: #FFFFFF;
  color: #000000;
}

@media (prefers-reduced-motion: reduce) {
  .flux-product {
    transition: none;
  }
}
</style>
