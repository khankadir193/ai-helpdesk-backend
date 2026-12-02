import express from "express";
import authenticate from "../../middleware/authenticate.js";
import searchController from "./search.controller.js";

const router = express.Router();

router.use(authenticate);
router.get("/", searchController.search);

export default router;
