import asyncHandler from "../../utils/asyncHandler.js";
import searchService from "./search.service.js";

const search = asyncHandler(async (req, res) => {
  const result = await searchService.globalSearch(req.user, req.query);
  res.status(200).json({
    status: "success",
    data: result,
  });
});

export default { search };
