import Order from '../models/Order.js';
import Product from '../models/Product.js';
import mongoose from 'mongoose';
import User from '../models/User.js';
import {mail} from '../utils/mailer.js';
import {escapeHtml} from '../utils/escapeHtml.js';

const validStatuses = ['Pending', 'Processing', 'Shipped', 'Delivered', 'Cancelled'];
// Keep in step with the amounts shown by the frontend cart
const DELIVERY_FEE = 450;
const FREE_DELIVERY_THRESHOLD = 5000;
const orderStatusEmail = (order, recipient) => mail(recipient.email, `Lumina order ${order.status}`, `Order status updated`, `<p>Hi <strong>${escapeHtml(recipient.name)}</strong>,</p><p>Order <strong>${order._id}</strong> is now <strong>${order.status}</strong>.</p><p>Payment method: ${order.paymentMethod}</p>`, `Hi ${recipient.name},\n\nOrder ${order._id} is now ${order.status}.\nPayment method: ${order.paymentMethod}.`).catch(console.error);

export async function create(req, res) {
    const customer = await User.findById(req.user.sub).select('emailVerified');
    if (!customer?.emailVerified) return res.status(403).json({message: 'Please verify your email before placing an order'});
    const {items = [], deliveryAddress = req.body.address} = req.body;
    if (req.body.paymentMethod && !['COD', 'Cash on Delivery'].includes(req.body.paymentMethod)) return res.status(400).json({message: 'Only Cash on Delivery is supported'});
    if (!Array.isArray(items) || !items.length) return res.status(400).json({message: 'Order must contain at least one item'});

    // Merge repeated products so that stock is checked against the combined quantity
    const wanted = new Map();
    for (const item of items) {
        const productId = String(item?.productId ?? '').toLowerCase();
        const qty = Number(item?.qty ?? item?.quantity);
        if (!/^[a-f\d]{24}$/.test(productId)) return res.status(400).json({message: 'Each item needs a valid product ID'});
        if (!Number.isInteger(qty) || qty < 1) return res.status(400).json({message: 'Each item quantity must be a positive integer'});
        wanted.set(productId, (wanted.get(productId) || 0) + qty);
    }

    const ps = await Product.find({_id: {$in: [...wanted.keys()]}, status: 'Active'});
    const m = new Map(ps.map(p => [p._id.toString(), p]));
    const lines = [];
    for (const [productId, qty] of wanted) {
        const p = m.get(productId);
        if (!p) return res.status(409).json({message: `Product ${productId} is unavailable`});
        // Name, price, image and seller always come from the database
        lines.push({productId, qty, name: p.name, price: p.price, image: p.image, sellerId: p.sellerId});
    }
    const subtotal = lines.reduce((s, i) => s + i.price * i.qty, 0);
    const deliveryFee = subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_FEE;

    const reserved = [];
    const release = () => Promise.all(reserved.map(i => Product.updateOne({_id: i.productId}, {$inc: {stock: i.qty, soldCount: -i.qty}})));
    let created, sellerUsers;
    try {
        for (const line of lines) {
            // The stock condition and the decrement happen in one atomic update
            const result = await Product.updateOne({_id: line.productId, status: 'Active', stock: {$gte: line.qty}}, {$inc: {stock: -line.qty, soldCount: line.qty}});
            if (!result.modifiedCount) {
                await release();
                return res.status(409).json({message: `Not enough stock for ${line.name}`});
            }
            reserved.push(line);
        }
        const sellerIds = [...new Set(lines.filter(i => i.sellerId).map(i => String(i.sellerId)))];
        sellerUsers = await User.find({_id: {$in: sellerIds}}).select('sellerSettings email name');
        const initialStatus = sellerUsers.length && sellerUsers.every(s => s.sellerSettings?.autoAccept) ? 'Processing' : 'Pending';
        created = await Order.create({
            customerId: req.user.sub,
            items: lines,
            deliveryAddress,
            deliveryFee,
            paymentMethod: 'COD',
            subtotal,
            totalAmount: subtotal + deliveryFee,
            status: initialStatus
        });
    } catch (error) {
        await release();
        throw error;
    }
    const customerUser = await User.findById(req.user.sub).select('name email');
    const sellers = sellerUsers;
    if (customerUser) orderStatusEmail(created, customerUser, 'customer');
    sellers.forEach(seller => orderStatusEmail(created, seller, 'seller'));
    res.status(201).json(created);
}

export const mine = async (req, res) => res.json(await Order.find({customerId: req.user.sub}).sort({createdAt: -1}));
export const sellerOrders = async (req, res) => {
    const sellerId = new mongoose.Types.ObjectId(req.user.sub);
    const orders = await Order.find({'items.sellerId': sellerId}).sort({createdAt: -1});
    res.json(orders)
};
export const one = async (req, res) => {
    const {id} = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({message: 'Valid order ID is required'});
    const filter = req.user.role === 'Administrator' ? {_id: id} : req.user.role === 'Seller' ? {
        _id: id,
        'items.sellerId': new mongoose.Types.ObjectId(req.user.sub)
    } : {_id: id, customerId: req.user.sub};
    const o = await Order.findOne(filter);
    o ? res.json(o) : res.status(404).json({message: 'Order not found'});
};
export const all = async (req, res) => res.json(await Order.find().sort({createdAt: -1}));
export const status = async (req, res) => {
    const nextStatus = validStatuses.find(s => s === req.body?.status);
    if (!nextStatus) return res.status(400).json({message: `Invalid status. Use: ${validStatuses.join(', ')}`});
    const filter = req.user.role === 'Seller' ? {
        _id: req.params.id,
        'items.sellerId': new mongoose.Types.ObjectId(req.user.sub)
    } : {_id: req.params.id};
    const previous = await Order.findOne(filter);
    if (!previous) return res.status(404).json({message: 'Order not found'});
    const update = {status: nextStatus};
    if (nextStatus === 'Delivered') update.paymentStatus = 'Paid';
    const order = await Order.findByIdAndUpdate(req.params.id, update, {new: true});
    const [customer, sellers] = await Promise.all([User.findById(order.customerId).select('name email'), User.find({_id: {$in: [...new Set(order.items.map(i => String(i.sellerId)))]}}).select('name email')]);
    if (customer) orderStatusEmail(order, customer, 'customer');
    sellers.forEach(seller => orderStatusEmail(order, seller, 'seller'));
    res.json(order);
};

export async function cancel(req, res) {
    const o = await Order.findOne({_id: req.params.id, customerId: req.user.sub});
    if (!o) return res.status(404).json({message: 'Order not found'});
    if (!['Pending', 'Processing'].includes(o.status)) return res.status(409).json({message: 'Cannot cancel order'});
    o.status = 'Cancelled';
    o.cancellationReason = req.body.reason;
    for (const i of o.items) await Product.updateOne({_id: i.productId}, {$inc: {stock: i.qty, soldCount: -i.qty}});
    res.json(await o.save());
}