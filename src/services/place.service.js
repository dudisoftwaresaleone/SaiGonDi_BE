import ApiError from '~/utils/ApiError.js'
import { StatusCodes } from 'http-status-codes'
import { mongoose } from 'mongoose'
import PlaceModel from '~/models/Place.model.js'
import UserModel from '~/models/User.model.js'
import CheckinModel from '~/models/Checkin.model.js'
import ReviewModel from '~/models/Review.model.js'
import WardModel from '~/models/Ward.model.js'

import { OBJECT_ID_RULE } from '~/utils/validators.js'
import CategoryModel from '~/models/Category.model.js'
import ServiceModel from '~/models/Service.model.js'
import { userBadgeService } from './userBadge.service.js'
import { errorHandler } from '~/middlewares/error.middleware.js'
import { buildDiacriticRegex } from '~/utils/textSearch.js'

const queryGenerate = async (id) => {
  if (id.match(OBJECT_ID_RULE)) {
    return { _id: new mongoose.Types.ObjectId(id) }
  }
  return { slug: id }
}


const createNew = async (placeData, userId) => {
  try {
    let status = 'pending'
    let verifiedBy = null
    if (userId) {
      try {
        const user = await UserModel.findById(userId).select('role')
        if (user && user.role === 'admin') {
          status = 'approved'
          verifiedBy = userId
        }
      } catch (err) {
        console.error('Failed to determine user role for createNew:', err)
      }
    }

    const newPlace = await PlaceModel.create({
      ...placeData,
      createdBy: userId,
      status,
      verifiedBy
    })
    return newPlace
  } catch (error) {
    throw error
  }
}
const getPlaceMessages = async () => {
  try {
    const matchConditions = { status: 'approved', messages: { $exists: true, $ne: null } }
    const placesWithMessages = await PlaceModel.find(matchConditions).select('name messages')
    return placesWithMessages
  } catch (error) {
    throw error
  }
}

// Sắp xếp theo tiêu chí chính + tiêu chí phụ + _id: cùng điểm 4.5 thì xếp theo số đánh giá / lượt xem,
// và thứ tự luôn ổn định giữa các trang (không bị trùng/sót địa điểm khi phân trang).
const buildPlaceSort = (field, order) => {
  const sort = { [field]: order }
  if (field === 'avgRating') {
    sort.totalRatings = -1
    sort.viewCount = -1
  } else {
    sort.avgRating = -1
  }
  sort._id = 1
  return sort
}

const getApprovedPlaces = async (queryParams) => {
  try {
    const sortByMapping = {
      'popular': 'viewCount',
      'newest': 'createdAt',
      'rating': 'avgRating',
    }

    const page = parseInt(queryParams.page, 10) || 1
    const limit = parseInt(queryParams.limit, 10) || 10
    const startIndex = (page - 1) * limit

    const sortBy = queryParams.sortBy || 'rating'
    const sortOrder = -1

    let matchConditions = { status: 'approved' }
    if (queryParams.categories && queryParams.categories !== 'all') {
      matchConditions.categories = queryParams.categories
    }

    if (queryParams.ward) {
      try {
        if (mongoose.Types.ObjectId.isValid(queryParams.ward)) {
          matchConditions.ward = new mongoose.Types.ObjectId(queryParams.ward)
        } else {
          console.log('Không lấy được ID khu vực:', queryParams.ward)
        }
      } catch (error) {
        console.error('lỗi :', queryParams.ward, error)
      }
    }

    if (queryParams.minRating !== undefined) {
      const rating = parseInt(queryParams.minRating, 10)
      if (!isNaN(rating) && rating >= 1 && rating <= 5) {
        // Bộ lọc FE ghi "Từ N sao" -> lấy các địa điểm có điểm >= N
        matchConditions.avgRating = { $gte: rating }
      }
    }


    if (queryParams.services) {
      try {
        let serviceIds = []

        if (Array.isArray(queryParams.services)) {
          serviceIds = queryParams.services
            .filter(id => id && typeof id === 'string')
            .map(id => new mongoose.Types.ObjectId(id))
        } else if (typeof queryParams.services === 'string') {
          if (queryParams.services.includes(',')) {
            serviceIds = queryParams.services.split(',')
              .map(id => id.trim())
              .filter(id => id)
              .map(id => new mongoose.Types.ObjectId(id))
          } else {
            serviceIds = [new mongoose.Types.ObjectId(queryParams.services)]
          }
        }
        if (serviceIds.length > 0) {
          matchConditions.services = { $all: serviceIds }
        }
      } catch (error) {
        console.error('Error processing service IDs:', queryParams.services, error)
      }
    }


    // find + count chạy song song thay vì tuần tự
    const [places, total] = await Promise.all([
      PlaceModel.find(matchConditions)
        .populate({
          path: 'categories',
          select: 'name icon _id'
        })
        .populate({
          path: 'services',
          select: 'name description _id'
        })
        .populate({
          path: 'ward',
          select: 'name'
        })
        .sort(buildPlaceSort(sortByMapping[sortBy] || 'avgRating', sortOrder))
        .skip(startIndex)
        .limit(limit)
        .select('name slug address avgRating images services categories ward viewCount createdAt totalRatings'),
      PlaceModel.countDocuments(matchConditions)
    ])

    return {
      places,
      pagination: {
        total,
        limit,
        page,
        totalPages: Math.ceil(total / limit)
      }
    }
  } catch (error) {
    throw error
  }
}

const getPlacesMapdata = async (queryParams = {}) => {
  try {
    const sortByMapping = {
      // location: 'location',
      latest: 'createdAt',
      rating: 'avgRating'
    }

    // Chỉ áp dụng limit nếu có query param limit
    const rawLimit = queryParams.limit
    let limit = null
    if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
      const parsed = parseInt(rawLimit, 10)
      if (!Number.isNaN(parsed) && parsed > 0) limit = parsed
    }

    const page = parseInt(queryParams.page, 10) || 1
    const startIndex = limit ? (page - 1) * limit : 0
    const sortBy = queryParams.sortBy || 'createdAt'
    const sortOrder = queryParams.sortOrder === 'desc' ? -1 : 1

    // Bỏ countDocuments (kết quả không được dùng) để giảm 1 truy vấn
    let query = PlaceModel.find({ status: 'approved' })
      .populate({
        path: 'categories',
        select: 'name icon'
      })
      .populate({
        path: 'ward',
        select: 'name'
      })
      .sort({ [sortByMapping[sortBy] || sortBy]: sortOrder })
      .select('name slug category address location avgRating images services')

    if (limit) {
      query = query.skip(startIndex).limit(limit)
    }

    const places = await query

    const returnPlaces = {
      places
    }
    return returnPlaces
  } catch (error) {
    throw error
  }
}

const getAllPlaces = async (queryParams = {}) => {
  try {
    const sortByMapping = {
      latest: 'createdAt',
      rating: 'avgRating'
    }
    const hasFilter = (queryParams.filter && queryParams.filter !== 'all')

    const filterParam = queryParams.filter
    const rawLimit = queryParams.limit
    let limit = null
    if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
      const parsed = parseInt(rawLimit, 10)
      if (!Number.isNaN(parsed) && parsed > 0) limit = parsed
    }
    const page = parseInt(queryParams.page, 10) || 1
    const startIndex = limit ? (page - 1) * limit : 0
    const sortBy = queryParams.sortBy || 'latest'
    const sortOrder = queryParams.sortOrder === 'desc' ? -1 : 1

    const matchConditions = {}

    if (queryParams.name) {
      const nameQuery = queryParams.name.toString().trim()
      if (nameQuery) {
        matchConditions.name = buildDiacriticRegex(nameQuery)
      }
    }

    if (hasFilter) {
      if (filterParam === 'approved') {
        matchConditions.status = { $in: ['approved'] }
      } else if (filterParam) {
        matchConditions.status = filterParam
      }
    } else {
      matchConditions.status = { $ne: 'deleted' }
    }

    const sortField = sortByMapping[sortBy] || sortBy

    let query = PlaceModel.find(matchConditions)
      .populate({
        path: 'categories',
        select: 'name icon description _id'
      })
      .populate({
        path: 'ward',
        select: 'name'
      })
      .populate({
        path: 'services',
        select: 'name description'
      })
      .sort({ [sortField]: sortOrder })

    if (limit) {
      query = query.skip(startIndex).limit(limit)
    }

    const places = await query

    const total = await PlaceModel.countDocuments(matchConditions)
    return {
      places,
      pagination: {
        total,
        limit: limit || total,
        page: limit ? page : 1,
        totalPages: limit ? Math.ceil(total / limit) : 1
      }
    }
  } catch (error) {
    throw error
  }
}

const getPlaceDetails = async (placeId) => {
  try {
    const query = await queryGenerate(placeId)

    const place = await PlaceModel.findOneAndUpdate(
      query,
      { $inc: { viewCount: 1 } },
      { new: true }
    )
      .populate({ path: 'categories', select: 'name icon description' })
      .populate({ path: 'likeBy', select: 'firstName lastName avatar' })
      .populate({ path: 'ward', select: 'name' })
      .populate({ path: 'createdBy', select: '_id firstName lastName avatar' }) // ← THÊM DÒNG NÀY
      .select(
        'categories status name slug description address district ward location avgRating totalRatings totalLikes likeBy images viewCount services createdBy'
      );

    if (!place) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Không tìm thấy địa điểm')
    }

    // Lấy danh sách đánh giá
    const allReviews = await ReviewModel.find({ placeId: place._id, _hidden: false })
      .populate({
        path: 'userId',
        select: 'firstName lastName avatar',
        match: { banned: false, _destroyed: false }
      })
      .select('comment rating createdAt')
      .sort({ createdAt: -1 })
      .lean()
    const validReviews = allReviews.filter(review => review.userId !== null)
    return {
      ...place.toObject(),
      reviews: validReviews
    }
  } catch (error) {
    throw error
  }
}

const updatePlaceService = async (placeId, updateData) => {
  try {
    const updatedPlaceService = await PlaceModel.findByIdAndUpdate(placeId, updateData, { new: true })
    if (!updatedPlaceService) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Place not found')
    }
    return updatedPlaceService
  } catch (error) {
    throw error
  }
}

const updatePlace = async (placeId, updateData) => {
  try {
    // Ảnh mới thêm 
    const imagesFromBody = updateData.images || []

    //Ảnh trước đó
    const existingImagesRaw = updateData.existingImages

    // Chuyển mảng thành chuỗi
    let existingImages = []
    if (existingImagesRaw) {
      if (Array.isArray(existingImagesRaw)) {
        existingImages = existingImagesRaw.filter(Boolean).map(String)
      } else if (typeof existingImagesRaw === 'string') {
        if (existingImagesRaw.includes(',')) {
          existingImages = existingImagesRaw.split(',').map(s => s.trim()).filter(Boolean)
        } else {
          existingImages = [existingImagesRaw.trim()].filter(Boolean)
        }
      }
    }

    // Normalize imagesFromBody to array of strings as well
    let newImages = []
    if (Array.isArray(imagesFromBody)) {
      newImages = imagesFromBody.filter(Boolean).map(String)
    } else if (typeof imagesFromBody === 'string') {
      newImages = [imagesFromBody]
    }

    // Gộp cả 2 mảng và loại bỏ trùng lặp
    const mergedImages = [...existingImages, ...newImages].filter(Boolean)
    const dedupedImages = Array.from(new Set(mergedImages))

    const dataToUpdate = {
      ...updateData,
      images: dedupedImages,
      updatedAt: new Date()
    }

    delete dataToUpdate.existingImages

    const updatedPlace = await PlaceModel.findByIdAndUpdate(placeId, dataToUpdate, { new: true })
    if (!updatedPlace) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Place not found')
    }
    return updatedPlace
  }
  catch (error) {
    throw error
  }
}

const destroyPlace = async (placeId) => {
  try {
    return await updatePlace(placeId, { status: 'deleted' })
  } catch (error) {
    throw error
  }
}

const favoritePlace = async (placeId, userId) => {
  try {
    const place = await PlaceModel.findById(placeId)
    if (!place || place.status !== 'approved') {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Place not found')
    }
    if (place.likeBy.includes(new mongoose.Types.ObjectId(userId))) {
      place.likeBy.pull(new mongoose.Types.ObjectId(userId))
    } else {
      place.likeBy.push(new mongoose.Types.ObjectId(userId))
    }
    await place.save()
    await place.updateTotalLikes()
    return place
  } catch (error) {
    throw error
  }
}

const addToFavorites = async (placeId, userId) => {
  try {
    const user = await UserModel.findById(userId)
    if (!user) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')
    }
    // Đã yêu thích rồi thì coi như thành công (FE có thể gửi lặp khi trạng thái tim chưa đồng bộ)
    if (!user.favorites.includes(placeId)) {
      user.favorites.push(placeId)
      await user.save()
    }
    return user
  } catch (error) {
    throw error
  }
}

const addViewCount = async (placeId, userId) => {
  try {
    const place = await PlaceModel.findById(placeId)
    if (!place || place.status !== 'approved') {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Place not found')
    }
    place.viewCount += 1
    await place.save()
    return place
  } catch (error) {
    throw error
  }
}

const removeFromFavorites = async (placeId, userId) => {
  try {
    const user = await UserModel.findById(userId)
    if (!user) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')
    }
    if (user.favorites.includes(placeId)) {
      user.favorites.pull(placeId)
      await user.save()
    }
    return user
  } catch (error) {
    throw error
  }
}

const checkinPlace = async (placeId, userId, checkinData) => {
  try {
    const user = await UserModel.findById(userId)
    if (!user) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Người dùng không tồn tại')
    }
    const place = await PlaceModel.findById(placeId)
    if (!place || place.status !== 'approved') {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Địa điểm không tồn tại')
    }
    const existingCheckin = await CheckinModel.findOne({ userId, placeId })
    if (existingCheckin) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Người dùng đã check-in địa điểm này trước đó')
    }
    const newCheckin = await CheckinModel.create({
      userId,
      placeId,
      ...checkinData
    })
    return newCheckin
  } catch (error) {
    throw error
  }
}

const getFavoritePlaces = async (userId) => {
  try {
    const user = await UserModel.findById(userId).populate('favorites')
    if (!user) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Người dùng không tồn tại')
    }
    return user.favorites
  } catch (error) {
    throw error
  }
}

const approvePlace = async (placeId, adminId) => {
  try {
    const place = await PlaceModel.findById(placeId)
    if (!place) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Không tìm thấy địa điểm.')
    }
    if (place.status === 'approved') {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Địa điểm đã được phê duyệt.')
    }
    place.status = 'approved'
    place.verifiedBy = adminId
    await place.save()
    return place
  } catch (error) {
    throw error
  }
}

const updatePlaceCoordinates = async (placeId, latitude, longitude) => {
  try {
    const place = await PlaceModel.findById(placeId)
    if (!place) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Không tìm thấy địa điểm.')
    }

    place.location.coordinates = [longitude, latitude]
    place.updatedAt = new Date()
    await place.save()

    return place
  } catch (error) {
    throw error
  }
}

const getAdminPlaceDetails = async (placeId) => {
  try {
    const place = await PlaceModel.findById(placeId)
      .populate({
        path: 'categories',
        select: 'name icon description'
      })
      .populate({
        path: 'likeBy',
        select: 'firstName lastName avatar'
      })
      .populate({
        path: 'createdBy',
        select: 'firstName lastName email'
      })
      .populate({
        path: 'verifiedBy',
        select: 'firstName lastName email'
      })
    if (!place) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Không tìm thấy địa điểm.')
    }
    return place
  } catch (error) {
    throw error
  }
}
const getPlaceServices = async (serviceId) => {
  try {
    if (!serviceId) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'serviceId is required')
    }
    let serviceObjectId = null
    try {
      serviceObjectId = new mongoose.Types.ObjectId(serviceId)
    } catch (err) {
      console.error(err)
    }

    const match = serviceObjectId ? { services: serviceObjectId, status: 'approved' } : { services: serviceId, status: 'approved' }

    const places = await PlaceModel.find(match)
      .populate({ path: 'categories', select: 'name icon' })
      .populate({ path: 'services', select: 'name description' })
      .populate({ path: 'ward', select: 'name' })
      .select('name slug address avgRating images services categories ward viewCount createdAt totalRatings')

    return places
  } catch (error) {
    throw error
  }
}

const getUserSuggestedPlaces = async (userId) => {
  try {
    const suggestedPlaces = await PlaceModel.find({
      createdBy: userId
    })
    return suggestedPlaces
  } catch (error) {
    throw error
  }
}

const getUserCheckins = async (userId) => {
  try {
    const checkins = await CheckinModel.find({ userId })
      .populate({
        path: 'placeId',
        select: 'name address ward district avgRating totalRatings images',
        populate: {
          path: 'ward',
          select: 'name'
        }
      });
    return checkins;
  } catch (error) {
    throw error;
  }
};


// Tìm kiếm không phân biệt dấu/hoa thường: "banh mi" và "bánh mì" cho cùng kết quả.
// Dùng buildDiacriticRegex (đã escape ký tự đặc biệt) thay vì nhét thẳng chuỗi người dùng vào $regex.
const searchPlaces = async (filterCriteria) => {
  try {
    const query = {}
    if (filterCriteria.query !== undefined && filterCriteria.query !== null) {
      const keyword = filterCriteria.query.toString().trim()
      // Từ khoá chỉ có dấu cách = chưa nhập gì: không trả về "tất cả" như một lần tìm hợp lệ
      if (!keyword) return []
      query.name = buildDiacriticRegex(keyword)
    }
    if (filterCriteria.category) {
      const category = await CategoryModel.findOne({ $or: [{ slug: filterCriteria.category }, { _id: filterCriteria.category }] }).select('_id')
      if (category) {
        query.categories = category._id
      }
    }
    if (filterCriteria.address) {
      query.address = buildDiacriticRegex(filterCriteria.address.toString().trim())
    }
    if (filterCriteria.district) {
      query.district = buildDiacriticRegex(filterCriteria.district.toString().trim())
    }
    if (filterCriteria.ward) {
      const wards = await WardModel.find({ name: buildDiacriticRegex(filterCriteria.ward.toString().trim()) }).select('_id')
      if (wards.length > 0) {
        query.ward = { $in: wards.map(w => w._id) }
      } else {
        query.ward = null
      }
    }
    if (filterCriteria.avgRating) {
      query.avgRating = { $gte: parseFloat(filterCriteria.avgRating) } // Minimum average rating
    }
    if (filterCriteria.totalRatings) {
      query.totalRatings = { $gte: parseInt(filterCriteria.totalRatings) } // Minimum total ratings
    }
    // limit tuỳ chọn (gợi ý tìm kiếm chỉ cần vài kết quả); tối đa 50 như trước
    const requestedLimit = parseInt(filterCriteria.limit, 10)
    const limit = Number.isNaN(requestedLimit) || requestedLimit <= 0 ? 50 : Math.min(requestedLimit, 50)
    const places = await PlaceModel.find({ ...query, status: 'approved' })
      .populate({
        path: 'categories',
        select: 'name icon'
      })
      .populate({
        path: 'ward',
        select: 'name'
      })
      .select('name slug address district ward avgRating totalRatings categories location images')
      .limit(limit) // Limit results for performance
    return places
  } catch (error) {
    throw error
  }
}

const getNearbyPlaces = async (queryParams) => {
  try {
    const { latitude, longitude, distance } = queryParams;
    const places = await PlaceModel.find({
      location: {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: [parseFloat(longitude), parseFloat(latitude)]
          },
          $maxDistance: parseInt(distance)
        }
      },
      status: 'approved'
    })
      .populate({
        path: 'categories',
        select: 'name icon'
      })
      .select('name slug address avgRating totalRatings images location')
      .limit(20); // Limit results for performance

    return places;
  } catch (error) {
    throw error;
  }
}
const getHotPlaces = async () => {
  try {
    const now = new Date()
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

    let hotPlaces = await CheckinModel.aggregate([
      { $match: { createdAt: { $gte: startOfMonth, $lte: now } } },
      { $group: { _id: '$placeId', totalCheckins: { $sum: 1 } } },
      { $sort: { totalCheckins: -1 } },
      {
        $lookup: {
          from: 'places',
          localField: '_id',
          foreignField: '_id',
          as: 'place'
        }
      },
      { $unwind: '$place' },
      {
        $lookup: {
          from: 'wards',
          localField: 'place.ward',
          foreignField: '_id',
          as: 'ward'
        }
      },
      { $unwind: { path: '$ward', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'categories',
          localField: 'place.categories',
          foreignField: '_id',
          as: 'categories'
        }
      },
      {
        $lookup: {
          from: 'services',
          localField: 'place.services',
          foreignField: '_id',
          as: 'services'
        }
      },
      {
        $project: {
          _id: 0,
          placeId: '$_id',
          totalCheckins: 1,
          name: '$place.name',
          description: '$place.description',
          address: '$place.address',
          ward: { _id: '$ward._id', name: '$ward.name' },
          district: '$place.district',
          location: '$place.location',
          images: '$place.images',
          avgRating: '$place.avgRating',
          totalRatings: '$place.totalRatings',
          totalLikes: '$place.totalLikes',
          likeBy: '$place.likeBy',
          createdBy: '$place.createdBy',
          verifiedBy: '$place.verifiedBy',
          createdAt: '$place.createdAt',
          updatedAt: '$place.updatedAt',
          slug: '$place.slug',
          categories: '$categories',
          services: '$services'
        }
      }
    ]);

    // Nếu không đủ 4 địa điểm hot, lấy thêm các địa điểm khác dựa trên lượt thích và đánh giá
    if (hotPlaces.length < 4) {
      const needed = 4 - hotPlaces.length;

      const extraPlaces = await PlaceModel.find({
        _id: { $nin: hotPlaces.map(p => p.placeId) }
      })
        .sort({ totalLikes: -1, avgRating: -1 }) // ưu tiên lượt thích và rating
        .limit(needed)
        .populate('ward categories services')
        .lean();

      const extraFormatted = extraPlaces.map(p => ({
        placeId: p._id,
        totalCheckins: 0,
        name: p.name,
        description: p.description,
        address: p.address,
        ward: p.ward ? { _id: p.ward._id, name: p.ward.name } : null,
        district: p.district,
        location: p.location,
        images: p.images,
        avgRating: p.avgRating,
        totalRatings: p.totalRatings,
        totalLikes: p.totalLikes,
        createdBy: p.createdBy,
        verifiedBy: p.verifiedBy,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        slug: p.slug,
        categories: p.categories,
        services: p.services
      }));

      hotPlaces = hotPlaces.concat(extraFormatted);
    }

    return hotPlaces
  } catch (error) {
    throw error
  }
}

const sharePlace = async (placeId, userId) => {
  try {
    const place = await PlaceModel.findById(placeId)
    if (!place) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Place not found')
    }
    place.shareCount += 1
    await place.save()

    const user = await UserModel.findById(userId)
    if (!user) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')
    }
    user.sharedPlaces.push({ place: placeId })
    await user.save()

    return place
  } catch (error) {
    throw error
  }
}

export const placeService = {
  createNew,
  getAllPlaces,
  getApprovedPlaces,
  getPlaceMessages,
  getPlaceServices,
  searchPlaces,
  getPlacesMapdata,
  addViewCount,
  getUserSuggestedPlaces,
  getAdminPlaceDetails,
  getPlaceDetails,
  updatePlace,
  destroyPlace,
  favoritePlace,
  addToFavorites,
  removeFromFavorites,
  checkinPlace,
  getFavoritePlaces,
  approvePlace,
  updatePlaceCoordinates,
  updatePlaceService,
  getUserCheckins,
  getNearbyPlaces,
  getHotPlaces,
  sharePlace
}