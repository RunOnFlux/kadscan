<script setup lang="ts">
import { useBlockFeed } from '~/composables/useBlockFeed';
import { useTransactionFeed } from '~/composables/useTransactionFeed';
import { useTransactionCount } from '~/composables/useTransactionCount';
import { useGasPriceStats } from '~/composables/useAverageGasPrice';
import { useCustomCardSettings } from '~/composables/useCustomCardSettings';
import { useSharedData } from '~/composables/useSharedData';
import { useBinance } from '~/composables/useBinance';

definePageMeta({
  layout: 'app',
})

useHead({
  title: 'Kadscan'
})

const content = useExplorerContent();
const { $coingecko } = useNuxtApp();
const { fetchKadenaCandlestickData } = useBinance();
const { kdaPrice, kdaVariation, kdaMarketCap, gasPriceStats: sharedGasStats } = useSharedData();

// This part is complex because the original fetch also gets chart data.
// For now, we will fetch it separately here. A deeper refactor could move this too.
const { data: chartData, status: cgStatus } = await useAsyncData('home-chart-etl', async () => {
  try {
    const binanceData = await fetchKadenaCandlestickData('1d', 14);

    if (binanceData && binanceData.data) {
      const prices = binanceData.data.map((kline: any) => [
        kline[0],
        parseFloat(kline[4]),
      ]);
      return { prices };
    }
  } catch (error) {
    console.error('Failed to fetch from Binance, falling back to CoinGecko', error);
  }

  return await $coingecko.request('coins/kadena/market_chart', {
      days: 14,
      interval: 'daily',
      vs_currency: 'usd',
    })
});

const isCustomizeModalOpen = ref(false);
const currentCardType = ref<import('~/composables/useCustomCardSettings').CardType>('blocks');

watch(isCustomizeModalOpen, (isOpen) => {
  if (isOpen) {
    document.body.classList.add('modal-open');
  } else {
    document.body.classList.remove('modal-open');
  }
});

onUnmounted(() => {
  document.body.classList.remove('modal-open');
});

function openModal(cardType: import('~/composables/useCustomCardSettings').CardType) {
  currentCardType.value = cardType;
  isCustomizeModalOpen.value = true;
}

const { sortedBlockGroups } = useBlockFeed();
const { sortedTransactionGroups } = useTransactionFeed();
const { getPreset } = useCustomCardSettings();
const transactionCardPreset = computed(() => getPreset('transactions').value);
const gasPriceStats = useGasPriceStats();
const transactionStats = useTransactionCount();

const transactionListTitle = computed(() => {
  return transactionCardPreset.value
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
});
</script>

<template>
  <div
    class="flex flex-col"
  >
    <HomeHero />

    <HomeDashboard
      :is-loading="cgStatus === 'pending'"
      :chart-data="chartData"
      :kadena-price="kdaPrice"
      :kadena-price-variation="kdaVariation"
      :market-cap="kdaMarketCap"
      :block-groups="sortedBlockGroups"
      :transactions-count="transactionStats"
      :gas-price-stats="gasPriceStats"
    />

    <FluxProductStrip
      v-if="content.products?.length"
      :products="content.products"
    />

    <div
      class="grid lg:grid-cols-2 gap-4 mb-4"
    >
      <div
        v-if="sortedBlockGroups.length === 0"
        class="grid lg:grid-cols-1 gap-4 lg:gap-6"
      >
        <SkeletonHomeBlockList />
      </div>
      <div
        v-else
        class="grid lg:grid-cols-1 gap-4 lg:gap-6"
      >
        <HomeList
          label="Recent Blocks"
          path="/blocks"
          :is-customizable="true"
          @customize="openModal('blocks')"
        >
          <TransitionGroup name="block-list" tag="div">
            <HomeBlock
              :key="blockGroup.height"
              :height="blockGroup.height"
              :chain-count="blockGroup.chains.size"
              :total-transactions="blockGroup.totalTransactions"
              :created-at="blockGroup.createdAt"
              :total-rewards="blockGroup.totalRewards"
              v-for="(blockGroup, index) in sortedBlockGroups"
              :index="index"
              :total-items="sortedBlockGroups.length"
            />
          </TransitionGroup>
        </HomeList>
      </div>
      <div
        v-if="sortedTransactionGroups.length === 0"
        class="grid lg:grid-cols-1 gap-4 lg:gap-6"
      >
        <SkeletonHomeTransactionList />
      </div>
      <div
        v-else
        class="grid lg:grid-cols-1 gap-4 lg:gap-6"
      >
        <HomeList
          :label="transactionListTitle"
          path="/transactions"
          :is-customizable="true"
          @customize="openModal('transactions')"
        >
        <TransitionGroup name="transaction-list" tag="div">
            <HomeTransaction
              :key="transaction.hash"
              :hash="transaction.hash"
              :sender="transaction.sender"
              :chain-id="transaction.chainId"
              :created-at="transaction.createdAt"
              :fee="transaction.fee"
              v-for="(transaction, index) in sortedTransactionGroups"
              :index="index"
              :total-items="sortedTransactionGroups.length"
            />
          </TransitionGroup>
        </HomeList>
      </div>
    </div>
    <FluxArticleCards
      v-if="content.articles.length"
      :articles="content.articles"
    />
    <CustomizeModal
      :is-open="isCustomizeModalOpen"
      :card-type="currentCardType"
      @close="isCustomizeModalOpen = false"
    />
  </div>
</template>

<style scoped>
.transaction-list-move,
.transaction-list-enter-active,
.transaction-list-leave-active {
  transition: all 0.5s ease;
}

.transaction-list-enter-from,
.transaction-list-leave-to {
  opacity: 0;
  transform: translateY(-30px);
}

.transaction-list-leave-active {
  position: absolute;
  width: 100%;
}

.block-list-move,
.block-list-enter-active,
.block-list-leave-active {
  transition: all 0.5s ease;
}

.block-list-enter-from,
.block-list-leave-to {
  opacity: 0;
  transform: translateY(-30px);
}

.block-list-leave-active {
  position: absolute;
  width: 100%;
}
</style>
