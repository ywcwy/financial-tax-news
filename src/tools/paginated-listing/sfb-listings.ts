import { createFscBureauListingSource } from "./fsc-listing.ts";

export function createSfbNewsSource() {
  return createFscBureauListingSource({
    name: "證期局「新聞稿」",
    url: "https://www.sfb.gov.tw/ch/home.jsp?id=95&parentpath=0%2C2",
    dateField: "新聞稿列表／發布日期",
  });
}

export function createSfbBulletinSource() {
  return createFscBureauListingSource({
    name: "證期局「最新消息」",
    url: "https://www.sfb.gov.tw/ch/home.jsp?id=96&parentpath=0%2C2",
    dateField: "最新消息列表／發布日期",
  });
}
