import mongoose, { Schema } from '../../mongo-db.js'
import { MODEL_ENROLLMENT_LOCK } from './constants'

export const EnrollmentLockSchema = new Schema({
  _id: {
    type: String,
    required: true
  },
  owner: {
    type: String,
    default: null
  },
  expiresAt: {
    type: Date,
    required: true
  }
})

export default mongoose.model(MODEL_ENROLLMENT_LOCK, EnrollmentLockSchema)
