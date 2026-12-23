variable "subscription_id" {
  type        = string
  description = "The Azure subscription to create things in."
}

variable "registry_name" {
  type        = string
  description = "Name of the container registry: letters and digits, unique across Azure."
}

variable "name" {
  type    = string
  default = "relayrcm"
}

variable "location" {
  type    = string
  default = "eastus2"
}

variable "node_count" {
  type    = number
  default = 2
}

variable "vm_size" {
  type    = string
  default = "Standard_D2s_v5"
}
