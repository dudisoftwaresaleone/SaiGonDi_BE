/* eslint-disable no-console */
// Xoá ĐÁNH GIÁ ĐỊA ĐIỂM và BÌNH LUẬN BÀI VIẾT MẪU để số liệu hiển thị là số liệu thật (bug "dữ liệu mẫu còn sót").
//
// Vì sao xoá thay vì viết lại: toàn bộ review/bình luận trong DB do seedRealisticData.js tạo từ 20 tài khoản mẫu
// (cùng vài câu mẫu lặp lại ở nhiều địa điểm/bài viết, ai cũng "4.5 (4 đánh giá)", bài nào cũng "5 bình luận").
// Viết thêm đánh giá mới cho người dùng không có thật chỉ là bịa thêm; nên bỏ hẳn và để người dùng thật tự đánh giá.
//
// Chỉ đụng tới nội dung do 20 tài khoản mẫu (SEED_EMAILS) tạo. Review/bình luận của tài khoản thật được giữ nguyên.
// Sau khi xoá, avgRating/totalRatings của MỌI địa điểm được tính lại từ review còn lại.
//
//   node src/scripts/purgeSeedFeedback.js                              -> DRY-RUN (mặc định), chỉ in kế hoạch
//   DB_NAMES=saigondi,SaiGonGo node src/scripts/purgeSeedFeedback.js --apply
//   node src/scripts/purgeSeedFeedback.js --restore <thư mục backup>           -> xem trước khôi phục
//   DB_NAMES=SaiGonGo node src/scripts/purgeSeedFeedback.js --restore <thư mục backup> --apply
//
// Mỗi lần --apply luôn ghi file backup (EJSON) trước khi xoá, mặc định vào ../_db_backups/<thời điểm>/<tên DB>/
// (đổi bằng BACKUP_DIR). Bản backup đủ để --restore lại nguyên trạng (review, bình luận, avgRating/totalRatings).
import 'dotenv/config'
import dns from 'dns'
dns.setServers(['8.8.8.8', '8.8.4.4'])
dns.setDefaultResultOrder('ipv4first')
import fs from 'fs'
import path from 'path'
import mongoose from 'mongoose'

const { EJSON } = mongoose.mongo.BSON
const APPLY = process.argv.includes('--apply')
const restoreIdx = process.argv.indexOf('--restore')
const RESTORE_DIR = restoreIdx > -1 ? process.argv[restoreIdx + 1] : null
const dbNames = (process.env.DB_NAMES || process.env.DATABASE_NAME || 'saigondi').split(',').map((s) => s.trim())

// 20 tài khoản mẫu do seedRealisticData.js tạo (không gồm tài khoản thật như tester/Google).
const SEED_EMAILS = [
  'admin@saigondi.com', 'user@saigondi.com', 'minhtuan.travel@gmail.com', 'phuongthao.foodie@gmail.com',
  'hoangnam.photo@gmail.com', 'thuytien.sg@gmail.com', 'baongoc.saigon@gmail.com', 'giahuy.vo98@gmail.com',
  'thutrang.traveler@gmail.com', 'minhkhoa.hcmc@gmail.com', 'quynhnhu.saigon@gmail.com', 'anhdung.ngo@gmail.com',
  'huongly.cafe@gmail.com', 'quanghai.runner@gmail.com', 'myduyen.arts@gmail.com', 'duchuy.lam@gmail.com',
  'thanhtruc.sg@gmail.com', 'thanhlong.foodtour@gmail.com', 'honganh.travel@gmail.com', 'thevinh.sg@gmail.com'
]

const round1 = (n) => Math.round(n * 10) / 10
const writeJson = (file, data) => fs.writeFileSync(file, EJSON.stringify(data, { relaxed: false }, 2), 'utf8')
const readJson = (file) => EJSON.parse(fs.readFileSync(file, 'utf8'), { relaxed: false })

// avgRating/totalRatings mới của mọi địa điểm, tính từ review hiện có trong DB (trừ các _id sẽ bị xoá nếu có)
async function planPlaceAggregates(db, excludeReviewIds = []) {
  const grouped = await db.collection('reviews').aggregate([
    ...(excludeReviewIds.length ? [{ $match: { _id: { $nin: excludeReviewIds } } }] : []),
    { $group: { _id: '$placeId', total: { $sum: 1 }, sum: { $sum: '$rating' } } }
  ]).toArray()
  const stats = new Map(grouped.map((g) => [String(g._id), g]))
  const places = await db.collection('places').find({}, { projection: { name: 1, avgRating: 1, totalRatings: 1 } }).toArray()
  const changes = []
  for (const p of places) {
    const s = stats.get(String(p._id))
    const totalRatings = s ? s.total : 0
    const avgRating = s ? round1(s.sum / s.total) : 0
    if ((p.totalRatings ?? 0) !== totalRatings || (p.avgRating ?? 0) !== avgRating) {
      changes.push({ _id: p._id, name: p.name, from: { avgRating: p.avgRating, totalRatings: p.totalRatings }, to: { avgRating, totalRatings } })
    }
  }
  return { places, changes }
}

const applyPlaceAggregates = (db, changes) =>
  changes.length
    ? db.collection('places').bulkWrite(
        changes.map((c) => ({ updateOne: { filter: { _id: c._id }, update: { $set: c.to } } })),
        { ordered: false }
      )
    : null

await mongoose.connect(process.env.MONGODB_URI, { dbName: dbNames[0] })

for (const dbName of dbNames) {
  const db = mongoose.connection.client.db(dbName)
  const mode = RESTORE_DIR ? 'KHÔI PHỤC' : 'XOÁ DỮ LIỆU MẪU'
  console.log(`\n=== DB: ${dbName} | ${mode} ${APPLY ? '(APPLY)' : '(dry-run, thêm --apply để ghi)'} ===`)

  if (RESTORE_DIR) {
    const dir = path.join(RESTORE_DIR, dbName)
    if (!fs.existsSync(dir)) { console.log(`  Không có backup cho DB này tại ${dir}, bỏ qua`); continue }
    const reviews = readJson(path.join(dir, 'reviews.json'))
    const comments = readJson(path.join(dir, 'blog_comments.json'))
    const placeAgg = readJson(path.join(dir, 'places_aggregates.json'))
    console.log(`  Backup: ${reviews.length} review, ${comments.length} bình luận, ${placeAgg.length} địa điểm (avgRating/totalRatings)`)
    if (!APPLY) continue
    // chỉ chèn lại những _id chưa tồn tại, chạy lại nhiều lần vẫn an toàn
    for (const [col, docs] of [['reviews', reviews], ['blog_comments', comments]]) {
      if (!docs.length) continue
      const existing = new Set((await db.collection(col).find({ _id: { $in: docs.map((d) => d._id) } }).project({ _id: 1 }).toArray()).map((d) => String(d._id)))
      const toInsert = docs.filter((d) => !existing.has(String(d._id)))
      if (toInsert.length) await db.collection(col).insertMany(toInsert, { ordered: false })
      console.log(`  ${col}: chèn lại ${toInsert.length}/${docs.length}`)
    }
    await db.collection('places').bulkWrite(
      placeAgg.map((p) => ({ updateOne: { filter: { _id: p._id }, update: { $set: { avgRating: p.avgRating, totalRatings: p.totalRatings } } } })),
      { ordered: false }
    )
    console.log(`  places: khôi phục avgRating/totalRatings của ${placeAgg.length} địa điểm`)
    continue
  }

  const seedUsers = await db.collection('users').find({ email: { $in: SEED_EMAILS } }).project({ email: 1 }).toArray()
  const seedIds = seedUsers.map((u) => u._id)
  console.log(`  Tài khoản mẫu tìm thấy: ${seedUsers.length}/${SEED_EMAILS.length}`)

  const reviews = await db.collection('reviews').find({ userId: { $in: seedIds } }).toArray()
  const comments = await db.collection('blog_comments').find({ userId: { $in: seedIds } }).toArray()
  const totalReviews = await db.collection('reviews').countDocuments({})
  const totalComments = await db.collection('blog_comments').countDocuments({})
  console.log(`  Review mẫu: ${reviews.length}/${totalReviews} (giữ lại ${totalReviews - reviews.length} review của tài khoản thật)`)
  console.log(`  Bình luận bài viết mẫu: ${comments.length}/${totalComments} (giữ lại ${totalComments - comments.length})`)

  const { places, changes } = await planPlaceAggregates(db, reviews.map((r) => r._id))
  console.log(`  Địa điểm đổi avgRating/totalRatings: ${changes.length}/${places.length}`)
  for (const c of changes.slice(0, 5)) {
    console.log(`    ${c.name}: ${c.from.avgRating} (${c.from.totalRatings}) -> ${c.to.avgRating} (${c.to.totalRatings})`)
  }
  if (changes.length > 5) console.log(`    ... và ${changes.length - 5} địa điểm khác`)

  if (!APPLY) continue

  // 1) Backup trước khi xoá bất cứ thứ gì
  const stamp = process.env.BACKUP_STAMP || new Date().toISOString().replace(/[:.]/g, '-')
  const root = process.env.BACKUP_DIR || path.resolve(process.cwd(), '..', '_db_backups')
  const dir = path.join(root, stamp, dbName)
  fs.mkdirSync(dir, { recursive: true })
  writeJson(path.join(dir, 'reviews.json'), reviews)
  writeJson(path.join(dir, 'blog_comments.json'), comments)
  writeJson(path.join(dir, 'places_aggregates.json'), places.map((p) => ({ _id: p._id, name: p.name, avgRating: p.avgRating ?? 0, totalRatings: p.totalRatings ?? 0 })))
  console.log(`  Đã backup vào ${dir}`)

  // 2) Xoá, 3) tính lại số liệu địa điểm
  const r1 = reviews.length ? await db.collection('reviews').deleteMany({ _id: { $in: reviews.map((r) => r._id) } }) : { deletedCount: 0 }
  const r2 = comments.length ? await db.collection('blog_comments').deleteMany({ _id: { $in: comments.map((c) => c._id) } }) : { deletedCount: 0 }
  await applyPlaceAggregates(db, changes)
  console.log(`  Đã xoá ${r1.deletedCount} review, ${r2.deletedCount} bình luận; cập nhật ${changes.length} địa điểm`)
}
await mongoose.disconnect()
