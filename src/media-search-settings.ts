export interface MediaSearchTopic {
  id: string;
  name: string;
  keywords: string[];
}

export const mediaSearchTopics: readonly MediaSearchTopic[] = [
  {
    id: "income-tax",
    name: "所得稅",
    keywords: [
      "綜合所得稅",
      "營利事業所得稅",
      "基本所得額",
      "最低稅負",
      "境外所得",
      "海外所得",
      "資本利得",
      "股利所得",
      "扣繳",
      "稅捐稽徵",
      "租稅協定",
      "租稅減免",
      "稅務行政",
    ],
  },
  {
    id: "inheritance-gift-tax",
    name: "遺產及贈與稅",
    keywords: [
      "遺產稅",
      "贈與稅",
      "遺贈稅",
      "遺產及贈與稅",
      "信託",
      "死亡給付",
      "保險給付",
      "財產移轉",
      "實質課稅",
      "受益人",
      "家族傳承",
    ],
  },
  {
    id: "cross-border-tax-information-exchange",
    name: "跨國稅務與資訊交換",
    keywords: [
      "CRS",
      "AEOI",
      "FATCA",
      "稅務用途資訊交換",
      "共同申報準則",
      "金融帳戶資訊",
      "實質受益人",
      "境外資金",
      "洗錢防制",
      "反避稅",
      "CFC",
      "受控外國企業",
      "BEPS",
      "租稅協定",
      "跨境申報",
    ],
  },
  {
    id: "high-asset-finance",
    name: "高資產金融監管",
    keywords: [
      "高資產客戶",
      "財富管理",
      "私人銀行",
      "家族辦公室",
      "信託",
      "保險",
      "投資型保單",
      "保險商品",
      "保經代",
      "境外基金",
      "外國有價證券",
      "私募基金",
      "金融控股",
      "銀行法",
      "證券交易法",
      "保險法",
      "金融消費者保護",
      "KYC",
      "AML",
      "制裁",
      "跨境金融服務",
    ],
  },
];

export function uniqueMediaKeywords(
  topics: readonly MediaSearchTopic[] = mediaSearchTopics,
) {
  const keywords = new Map<string, Set<string>>();
  for (const topic of topics) {
    for (const keyword of topic.keywords) {
      const topicIds = keywords.get(keyword) ?? new Set<string>();
      topicIds.add(topic.id);
      keywords.set(keyword, topicIds);
    }
  }
  return [...keywords].map(([keyword, topicIds]) => ({
    keyword,
    topicIds: [...topicIds],
  }));
}
