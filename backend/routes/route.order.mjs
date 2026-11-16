import { Router } from "express";

import { protect } from "../middlewares/middleware.mjs";
import { cancelMyOrder } from "../services/service.order.mjs";
import { startPayHere } from "../services/service.payment.mjs";

const router = Router();

router.post("/:orderId/cancel", protect, async (req, res, next) => {
    try {
        const data = await cancelMyOrder(req.user.id, req.params.orderId);

        res.set("Cache-Control", "no-store");
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return next(error);
    }
});

router.post("/:orderId/payment", protect, async (req, res, next) => {
    try {

        const data = await startPayHere(req.user.id, req.params.orderId);
        res.set("Cache-Control", "no-store");
        return res.json({ success: true, data })

    } catch (error) {
        return next(error)
    }
})

export default router;