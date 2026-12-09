import { createFscBureauListingSource } from "./fsc-listing.ts";

export function createInsuranceNewsSource() {
  return createFscBureauListingSource({
    name: "保險局「新聞稿」",
    url: "https://www.ib.gov.tw/ch/home.jsp?id=239&parentpath=0%2C2%2C238",
    dateField: "新聞稿列表／發布日期",
  });
}

export function createInsuranceAnnouncementsSource() {
  return createFscBureauListingSource({
    name: "保險局「重要公告」",
    url: "https://www.ib.gov.tw/ch/home.jsp?id=35&parentpath=0%2C2",
    dateField: "重要公告列表／發布日期",
  });
}
